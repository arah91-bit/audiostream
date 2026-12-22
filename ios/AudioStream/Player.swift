import UIKit
import AVFoundation
import Foundation
import MediaPlayer
import Network
import UniformTypeIdentifiers

@MainActor
final class Player {
    private let client: ServerClient
    private let downloads: Downloads
    private let journal: ProgressJournal
    private let network = NWPathMonitor()
    private let player = AVPlayer()
    private let audio = AVAudioSession.sharedInstance()
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var itemObservation: NSKeyValueObservation?
    private var playbackObservation: NSKeyValueObservation?
    private var audioObservers: [NSObjectProtocol] = []
    private var remoteTargets: [(MPRemoteCommand, Any)] = []
    private var remoteSession: UUID?
    private var artwork: MPMediaItemArtwork?
    private var artworkTask: Task<Void, Never>?
    private var backInterval = 15.0
    private var forwardInterval = 30.0
    private var audioActive = false
    private var interrupted = false
    private var resumeAfterInterruption = false
    private var source: TrackSource?
    private var session: [String: Any]?
    private var tracks: [[String: Any]] = []
    private var trackIndex: Int?
    private var itemID: String?
    private var position: Double = 0
    private var seekTarget: Double?
    private var duration: Double = 0
    private var speed: Float = 1
    private var wantsPlay = false
    private var finished = false
    private var failure: String?
    private var sleepAt: Date?
    private var sleepChapter: Double?
    private var resumePosition = ResumePosition(currentTime: 0, changedAt: 0)
    private var listening = PlaybackClock()
    private var operation = 0
    var onChange: (([String: Any]) -> Void)?

    init(client: ServerClient, downloads: Downloads) {
        self.client = client
        self.downloads = downloads
        journal = ProgressJournal(client: client, listener: downloads.listener)
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
                                                       queue: .main) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        playbackObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor in self?.updateNowPlaying() }
        }
        observeAudioSession()
        downloads.onCompleted = { [weak self] id in
            guard let self, self.itemID == id, self.source != nil, !self.finished,
                  let session = self.session, let tracks = self.downloads.matchingTracks(session) else { return }
            // Replace the live asset at its current offset without reopening the session.
            self.readPosition()
            self.tracks = tracks
            self.trackIndex = nil
            self.seek(self.position)
        }
        journal.onReconciled = { [weak self] item, time, stamp in
            guard let self, !self.resumePosition.readAlong, !self.wantsPlay,
                  self.position == self.resumePosition.currentTime else { return }
            self.mirrorPosition(item: item, time: time, changedAt: stamp)
        }
        network.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.reconnect() }
        }
        network.start(queue: DispatchQueue(label: "app.audiostream.listener.connectivity"))
        journal.flush()
    }

    deinit {
        network.cancel()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        for observer in audioObservers { NotificationCenter.default.removeObserver(observer) }
        for (command, target) in remoteTargets { command.removeTarget(target) }
    }

    var state: [String: Any]? {
        guard let itemID, let session else { return nil }
        return ["itemId": itemID, "position": position, "positionChangedAt": resumePosition.changedAt,
                "playing": wantsPlay && failure == nil,
                "fromDownload": source == nil && player.currentItem != nil && failure == nil,
                "finished": finished, "error": failure as Any? ?? NSNull(), "session": session]
    }

    func open(_ manifest: [String: Any], autoPlay: Bool) {
        guard let id = manifest["libraryItemId"] as? String,
              let tracks = manifest["tracks"] as? [[String: Any]], !tracks.isEmpty,
              let duration = manifest["duration"] as? Double, duration.isFinite, duration > 0 else { return }
        if session?["sessionId"] as? String == manifest["sessionId"] as? String && itemID == id &&
            manifest["fromReader"] as? Bool != true { return }
        stop()
        itemID = id
        session = manifest
        self.tracks = downloads.matchingTracks(manifest) ?? tracks
        self.duration = duration
        let serverPosition = manifest["currentTime"] as? Double ?? 0
        let offline = (manifest["sessionId"] as? String)?.hasPrefix("offline-") == true
        let lastUpdate = manifest["positionLastUpdate"] as? Int64 ?? 0
        resumePosition = journal.resumePosition(id, fallback: serverPosition, offline: offline,
                                                changedAt: manifest["positionChangedAt"] as? Int64 ?? lastUpdate,
                                                lastUpdate: lastUpdate, readAlong: manifest["readAlong"] as? Bool == true)
        resumePosition.currentTime = min(duration, max(0, resumePosition.currentTime))
        wantsPlay = autoPlay
        installRemoteCommands()
        if let path = manifest["coverUrl"] as? String {
            let key = remoteSession
            artworkTask = Task { [weak self, downloads] in
                guard let data = await downloads.cover(id, path: path), let image = UIImage(data: data),
                      !Task.isCancelled, let self, self.remoteSession == key else { return }
                self.artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.updateNowPlaying()
            }
        }
        seek(resumePosition.currentTime)
    }

    func mirrorPosition(item: String, time: Double, changedAt: Int64) {
        guard item == itemID, time <= duration,
              let point = resumePosition.mirroring(time: time, changedAt: changedAt) else { return }
        resumePosition = point
        seek(time)
    }

    func control(item: String, command: String, value: Double) {
        guard item == itemID else { return }
        switch command {
        case "play":
            // iOS may omit an interruption-ended notification when another app takes over.
            interrupted = false
            resumeAfterInterruption = false
            play()
        case "pause":
            pause()
        case "seek":
            if value.isFinite {
                seek(value)
                checkpoint(explicit: true)
            }
        case "speed":
            if (0.5...5).contains(value) {
                readPosition()
                speed = Float(value)
                if wantsPlay, seekTarget == nil { startAudio() }
            }
        case "sleep": sleepAt = value > 0 && value.isFinite ? Date(timeIntervalSince1970: value / 1000) : nil
        case "chapterSleep": sleepChapter = value > 0 && value.isFinite ? value : nil
        case "stop": stop()
        default: return
        }
        publish()
    }

    func stop() {
        pause()
        listening = PlaybackClock()
        operation += 1
        player.replaceCurrentItem(with: nil)
        source?.cancel()
        source = nil
        itemObservation = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        itemID = nil
        session = nil
        tracks = []
        trackIndex = nil
        seekTarget = nil
        sleepAt = nil
        sleepChapter = nil
        finished = false
        failure = nil
        removeRemoteCommands()
    }

    private func seek(_ time: Double) {
        guard let session, !tracks.isEmpty else { return }
        readPosition()
        listening.suspend()
        position = min(duration, max(0, time))
        finished = false
        failure = nil
        let index = tracks.lastIndex(where: { ($0["startOffset"] as? Double ?? 0) <= position }) ?? 0
        let track = tracks[index]
        let offset = track["startOffset"] as? Double ?? 0
        if trackIndex != index {
            guard let path = track["streamUrl"] as? String else { return }
            player.pause()
            source?.cancel()
            source = nil
            let pathExtension = Downloads.fileExtension(track)
            let url = downloads.localTrack(session, index: index)
            let offline = (session["sessionId"] as? String)?.hasPrefix("offline-") == true
            if offline && url == nil {
                failure = "The downloaded audio could not be opened."
                wantsPlay = false
                publish()
                return
            }
            let asset: AVURLAsset
            if let url {
                asset = AVURLAsset(url: url)
            } else {
                let remote = TrackSource(client: client, listener: downloads.listener, path: path, fileExtension: pathExtension)
                asset = remote.asset
                source = remote
            }
            let item = AVPlayerItem(asset: asset)
            item.audioTimePitchAlgorithm = .timeDomain
            player.replaceCurrentItem(with: item)
            trackIndex = index
            itemObservation = item.observe(\.status, options: [.new]) { [weak self, weak item] observed, _ in
                guard observed.status == .failed else { return }
                Task { @MainActor in
                    guard let self, self.player.currentItem === item else { return }
                    self.failure = "Could not play this audio track. Check your connection and try again."
                    self.seekTarget = nil
                    self.pause()
                    self.publish()
                }
            }
            if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
            endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime,
                                                                  object: item, queue: .main) { [weak self, weak item] _ in
                Task { @MainActor in
                    guard let self, self.player.currentItem === item else { return }
                    self.advance()
                }
            }
        }
        operation += 1
        let currentOperation = operation
        seekTarget = position
        player.seek(to: CMTime(seconds: max(0, position - offset), preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.operation == currentOperation else { return }
                self.seekTarget = nil
                if self.wantsPlay && self.failure == nil { self.startAudio() }
                self.publish()
            }
        }
        publish()
    }

    private func play() {
        guard !wantsPlay else { return }
        wantsPlay = true
        if finished {
            seek(0)
        } else if failure != nil {
            trackIndex = nil
            seek(position)
        } else if seekTarget == nil {
            startAudio()
        }
    }

    private func pause() {
        player.pause()
        checkpointPosition()
        listening.suspend()
        wantsPlay = false
        resumeAfterInterruption = false
        deactivateAudio()
    }

    private func startAudio() {
        guard !interrupted else {
            wantsPlay = false
            resumeAfterInterruption = true
            return
        }
        do {
            if !audioActive {
                try audio.setCategory(.playback, mode: .spokenAudio)
                try audio.setActive(true)
                audioActive = true
            }
            player.rate = speed
            listening.start(position, rate: Double(speed))
        } catch {
            failure = "Could not activate audio playback."
            wantsPlay = false
        }
    }

    private func deactivateAudio() {
        guard audioActive else { return }
        try? audio.setActive(false, options: .notifyOthersOnDeactivation)
        audioActive = false
    }

    private func observeAudioSession() {
        let notifications = NotificationCenter.default
        audioObservers = [
            notifications.addObserver(forName: AVAudioSession.interruptionNotification,
                                      object: audio, queue: .main) { [weak self] notification in
                guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
                let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let shouldResume = AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
                Task { @MainActor in self?.handleInterruption(type, shouldResume: shouldResume) }
            },
            notifications.addObserver(forName: AVAudioSession.routeChangeNotification,
                                      object: audio, queue: .main) { [weak self] notification in
                guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                      AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
                Task { @MainActor in
                    guard let self, self.wantsPlay || self.resumeAfterInterruption else { return }
                    self.pause()
                    self.publish()
                }
            }
        ]
    }

    private func handleInterruption(_ type: AVAudioSession.InterruptionType, shouldResume: Bool) {
        switch type {
        case .began:
            guard !interrupted, audioActive || wantsPlay else { return }
            interrupted = true
            audioActive = false
            resumeAfterInterruption = wantsPlay
            player.pause()
            checkpointPosition()
            listening.suspend()
            wantsPlay = false
        case .ended:
            guard interrupted else { return }
            interrupted = false
            let resume = resumeAfterInterruption && shouldResume
            resumeAfterInterruption = false
            if resume { play() }
        @unknown default: return
        }
        publish()
    }

    func setSkipIntervals(item: String, back: Double, forward: Double) {
        guard item == itemID, (1...600).contains(back), (1...600).contains(forward) else { return }
        backInterval = back
        forwardInterval = forward
        let center = MPRemoteCommandCenter.shared()
        center.skipBackwardCommand.preferredIntervals = [NSNumber(value: back)]
        center.skipForwardCommand.preferredIntervals = [NSNumber(value: forward)]
    }

    private func installRemoteCommands() {
        let key = UUID()
        remoteSession = key
        let center = MPRemoteCommandCenter.shared()
        if let itemID { setSkipIntervals(item: itemID, back: backInterval, forward: forwardInterval) }
        let commands: [(MPRemoteCommand, String)] = [
            (center.skipBackwardCommand, "back"),
            (center.skipForwardCommand, "forward"),
            (center.playCommand, "play"),
            (center.pauseCommand, "pause"),
            (center.togglePlayPauseCommand, "toggle"),
            (center.changePlaybackPositionCommand, "seek")
        ]
        remoteTargets = commands.map { command, action in
            command.isEnabled = true
            let target = command.addTarget { [weak self] event in
                let value = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime
                if action == "seek", value?.isFinite != true { return .commandFailed }
                Task { @MainActor in
                    guard let self, self.remoteSession == key, let item = self.itemID else { return }
                    if action == "back" || action == "forward" {
                        let delta = action == "back" ? -self.backInterval : self.forwardInterval
                        self.control(item: item, command: "seek", value: min(self.duration, max(0, self.position + delta)))
                        return
                    }
                    let playing = self.wantsPlay || self.resumeAfterInterruption
                    let resolved = action == "toggle" ? (playing ? "pause" : "play") : action
                    self.control(item: item, command: resolved, value: value ?? 0)
                }
                return .success
            }
            return (command, target)
        }
    }

    private func removeRemoteCommands() {
        guard remoteSession != nil else { return }
        artworkTask?.cancel()
        artworkTask = nil
        artwork = nil
        remoteSession = nil
        for (command, target) in remoteTargets {
            command.removeTarget(target)
            command.isEnabled = false
        }
        remoteTargets.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    private func updateNowPlaying() {
        guard let session, remoteSession != nil else { return }
        let playing = wantsPlay && player.timeControlStatus == .playing && seekTarget == nil && failure == nil
        if playing { readPosition() }
        var metadata: [String: Any] = [
            MPMediaItemPropertyTitle: session["title"] as? String ?? "AudioStream",
            MPMediaItemPropertyArtist: session["authorName"] as? String ?? "",
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: speed,
            MPNowPlayingInfoPropertyPlaybackRate: playing ? speed : 0
        ]
        if let artwork { metadata[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = metadata
    }

    private func advance() {
        guard let trackIndex else { return }
        if trackIndex + 1 < tracks.count, let offset = tracks[trackIndex + 1]["startOffset"] as? Double {
            seek(offset)
        } else {
            readPosition()
            listening.suspend()
            finished = true
            wantsPlay = false
            position = duration
            player.pause()
            checkpoint(completed: true)
            deactivateAudio()
            publish()
        }
    }

    private func tick() {
        guard wantsPlay, readPosition() else { return }
        if sleepAt.map({ $0 <= Date() }) == true || sleepChapter.map({ $0 <= position }) == true {
            sleepAt = nil
            sleepChapter = nil
            if let itemID { control(item: itemID, command: "pause", value: 0) }
        }
        if abs(position - resumePosition.currentTime) >= 5 { checkpoint() }
        if let state { onChange?(state) }
    }

    @discardableResult
    private func readPosition() -> Bool {
        let time = player.currentTime().seconds
        guard let trackIndex, seekTarget == nil, !finished, failure == nil,
              player.currentItem?.status == .readyToPlay, time.isFinite else { return false }
        let offset = tracks[trackIndex]["startOffset"] as? Double ?? 0
        position = min(duration, max(0, offset + time))
        listening.sample(position)
        return true
    }

    func checkpointPosition() {
        readPosition()
        checkpoint()
    }

    func close() {
        stop()
        journal.close()
        network.cancel()
    }

    func reconnect() { journal.flush() }
    func localPosition(_ item: String) -> [String: Any] { journal.localPosition(item) }

    func refresh() {
        reconnect()
        readPosition()
        publish()
    }

    private func checkpoint(completed: Bool = false, explicit: Bool = false) {
        // A paused decoder can round a mirrored offset to a nearby frame.
        guard let itemID, position != resumePosition.currentTime || completed,
              explicit || completed || listening.pending > 0,
              let sessionID = session?["sessionId"] as? String,
              let stamp = journal.save(item: itemID, session: sessionID, position: position, duration: duration,
                                       listened: listening.pending, finished: completed,
                                       previousActivity: resumePosition.changedAt) else { return }
        listening.saved()
        resumePosition = ResumePosition(currentTime: position, changedAt: stamp)
    }

    private func publish() {
        updateNowPlaying()
        if let state { onChange?(state) }
    }
}

@MainActor
private final class TrackSource: NSObject, AVAssetResourceLoaderDelegate {
    let asset: AVURLAsset
    private let client: ServerClient
    private let listener: String
    private let path: String
    private let fileType: String
    private var requests: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(client: ServerClient, listener: String, path: String, fileExtension: String) {
        self.client = client
        self.listener = listener
        self.path = path
        fileType = UTType(filenameExtension: fileExtension)?.identifier ?? UTType.audio.identifier
        asset = AVURLAsset(url: URL(string: "audiostream-media://track/audio.\(fileExtension)")!)
        super.init()
        asset.resourceLoader.setDelegate(self, queue: .main)
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        let key = ObjectIdentifier(request)
        requests[key] = Task {
            defer { requests.removeValue(forKey: key) }
            do {
                try await serve(request)
                try Task.checkCancellation()
                request.finishLoading()
            } catch is CancellationError {
                // AVFoundation has already canceled the request.
            } catch {
                request.finishLoading(with: error)
            }
        }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
        requests.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }

    func cancel() {
        for task in requests.values { task.cancel() }
        requests.removeAll()
    }

    private func serve(_ request: AVAssetResourceLoadingRequest) async throws {
        let dataRequest = request.dataRequest
        var offset = dataRequest?.currentOffset ?? 0
        var limit = dataRequest.map { $0.requestedOffset + Int64($0.requestedLength) } ?? 1
        let unbounded = dataRequest?.requestsAllDataToEndOfResource == true
        repeat {
            try Task.checkCancellation()
            let end = unbounded ? offset + 1_048_575 : min(limit - 1, offset + 1_048_575)
            if end < offset { break }
            let (bytes, response) = try await client.data("GET", path, listener: listener, headers: [
                "Range": "bytes=\(offset)-\(end)"
            ])
            guard response.statusCode == 206,
                  let header = response.value(forHTTPHeaderField: "Content-Range"),
                  let range = AudioRange(header), range.first == offset, range.last <= end,
                  range.last - range.first + 1 == bytes.count else {
                throw ListenerError("The server did not return the requested audio range")
            }
            if let info = request.contentInformationRequest {
                info.contentType = fileType
                info.contentLength = range.total
                info.isByteRangeAccessSupported = true
            }
            if unbounded { limit = range.total }
            else { limit = min(limit, range.total) }
            dataRequest?.respond(with: bytes)
            offset = range.last + 1
        } while dataRequest != nil && offset < limit
    }
}
