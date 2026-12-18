import AVFoundation
import Foundation
import ImageIO
import MediaPlayer
import Network
import UniformTypeIdentifiers
import UIKit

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
    private var artworkTask: Task<Void, Never>?
    private var artwork: MPMediaItemArtwork?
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
    private var acquisitionAutoplayPending = false
    private var started = false
    private var finished = false
    private var failure: String?
    private var sleepAt: Date?
    private var sleepChapter: Double?
    private var lastJournalPosition: Double = 0
    private var listening = ListeningTime()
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
        playbackObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, change in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.updateListening(status: change.newValue) }
                Task { @MainActor in self?.publish() }
            } else {
                Task { @MainActor in
                    self?.updateListening()
                    self?.publish()
                }
            }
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
        journal.onReconciled = { [weak self] item, time, _ in
            guard let self, self.itemID == item, self.position == self.lastJournalPosition else { return }
            self.lastJournalPosition = time
            self.seek(time)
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
        artworkTask?.cancel()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        for observer in audioObservers { NotificationCenter.default.removeObserver(observer) }
        for (command, target) in remoteTargets { command.removeTarget(target) }
    }

    var state: [String: Any]? {
        guard let itemID, let session else { return nil }
        return ["itemId": itemID, "position": position, "playing": wantsPlay && failure == nil,
                "started": started, "fromDownload": source == nil && player.currentItem != nil && failure == nil,
                "finished": finished, "error": failure as Any? ?? NSNull(), "session": session]
    }

    func open(_ manifest: [String: Any], autoPlay: Bool, acquisition: Bool, foreground: Bool) {
        guard let id = manifest["libraryItemId"] as? String else { return }
        guard let tracks = manifest["tracks"] as? [[String: Any]], !tracks.isEmpty,
              let duration = manifest["duration"] as? Double, duration.isFinite, duration > 0,
              !acquisition || (autoPlay && foreground && !wantsPlay && !resumeAfterInterruption) else {
            if acquisition {
                onChange?(["itemId": id, "position": manifest["currentTime"] as? Double ?? 0, "playing": false,
                           "started": false, "finished": false, "error": NSNull(), "session": manifest,
                           "autoplayBlocked": true])
            }
            return
        }
        let passage = acquisition ? nil : ProgressJournal.passageTime(manifest["passageTime"], duration: duration)
        if passage == nil && session?["sessionId"] as? String == manifest["sessionId"] as? String && itemID == id { return }
        stop()
        acquisitionAutoplayPending = acquisition
        itemID = id
        session = manifest
        session?.removeValue(forKey: "passageTime")
        self.tracks = downloads.matchingTracks(manifest) ?? tracks
        self.duration = duration
        let serverPosition = manifest["currentTime"] as? Double ?? 0
        let offline = (manifest["sessionId"] as? String)?.hasPrefix("offline-") == true
        let resume = journal.resumePosition(id, fallback: serverPosition, offline: offline,
                                            changedAt: manifest["positionChangedAt"] as? Int64 ?? 0,
                                            lastUpdate: manifest["positionLastUpdate"] as? Int64 ?? 0)
        lastJournalPosition = min(duration, max(0, resume))
        wantsPlay = autoPlay
        installRemoteCommands()
        if let path = manifest["coverUrl"] as? String, let remoteSession {
            artworkTask = Task { [weak self, downloads] in
                guard let data = await downloads.artwork(id, path: path, connected: !offline),
                      !Task.isCancelled, let self, self.remoteSession == remoteSession,
                      let source = CGImageSourceCreateWithData(data as CFData, nil),
                      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: 512
                      ] as CFDictionary) else { return }
                let cover = UIImage(cgImage: image)
                self.artwork = MPMediaItemArtwork(boundsSize: cover.size) { _ in cover }
                self.updateNowPlaying()
            }
        }
        // An explicit reader handoff acts like a seek, including a rewind to zero.
        // Checkpoint it so an older pending sync cannot move us back on reconnect.
        seek(passage ?? lastJournalPosition)
        if let passage, position == passage, failure == nil { checkpoint() }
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
            if cancelAcquisitionAutoplay() { return }
            pause()
        case "cancelAutoplay":
            cancelAcquisitionAutoplay()
            return
        case "seek":
            if value.isFinite {
                seek(value)
                checkpoint()
            }
        case "speed":
            if (0.5...5).contains(value) {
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

    @discardableResult
    func cancelAcquisitionAutoplay() -> Bool {
        updateListening()
        guard acquisitionAutoplayPending, var blocked = state else { return false }
        blocked["playing"] = false
        blocked["autoplayBlocked"] = true
        stop()
        onChange?(blocked)
        return true
    }

    func stop() {
        pause()
        acquisitionAutoplayPending = false
        started = false
        operation += 1
        artworkTask?.cancel()
        artworkTask = nil
        artwork = nil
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
        let target = min(duration, max(0, time))
        let index = tracks.lastIndex(where: { ($0["startOffset"] as? Double ?? 0) <= target }) ?? 0
        let track = tracks[index]
        let offset = track["startOffset"] as? Double ?? 0
        let path = track["streamUrl"] as? String
        guard trackIndex == index || path != nil else { return }
        listening.setAudible(false)
        position = target
        finished = false
        failure = nil
        seekTarget = target
        operation += 1
        let currentOperation = operation
        if trackIndex != index, let path {
            player.pause()
            source?.cancel()
            source = nil
            let pathExtension = Downloads.fileExtension(track)
            let url = downloads.localTrack(session, index: index)
            let offline = (session["sessionId"] as? String)?.hasPrefix("offline-") == true
            if offline && url == nil {
                failure = "The downloaded audio could not be opened."
                wantsPlay = false
                seekTarget = nil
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
        listening.setAudible(false)
        wantsPlay = false
        player.pause()
        checkpointPosition()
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
            updateListening()
        } catch {
            listening.setAudible(false)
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
                    if self.cancelAcquisitionAutoplay() { return }
                    self.pause()
                    self.publish()
                }
            }
        ]
    }

    private func handleInterruption(_ type: AVAudioSession.InterruptionType, shouldResume: Bool) {
        switch type {
        case .began:
            if cancelAcquisitionAutoplay() { return }
            guard !interrupted, audioActive || wantsPlay else { return }
            listening.setAudible(false)
            interrupted = true
            audioActive = false
            resumeAfterInterruption = wantsPlay
            player.pause()
            checkpointPosition()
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

    private func installRemoteCommands() {
        let key = UUID()
        remoteSession = key
        let center = MPRemoteCommandCenter.shared()
        let commands: [(MPRemoteCommand, String)] = [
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
        remoteSession = nil
        for (command, target) in remoteTargets {
            command.removeTarget(target)
            command.isEnabled = false
        }
        remoteTargets.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    private func updateListening(status: AVPlayer.TimeControlStatus? = nil) {
        let status = status ?? player.timeControlStatus
        let audible = wantsPlay && !interrupted && !finished && failure == nil
            && seekTarget == nil && status == .playing
        if audible {
            started = true
            acquisitionAutoplayPending = false
        }
        listening.setAudible(audible)
    }

    private func updateNowPlaying() {
        guard let session, remoteSession != nil else { return }
        let playing = wantsPlay && player.timeControlStatus == .playing && seekTarget == nil && failure == nil
        if playing { readPosition() }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: session["title"] as? String ?? "AudioStream",
            MPMediaItemPropertyArtist: session["authorName"] as? String ?? "",
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: speed,
            MPNowPlayingInfoPropertyPlaybackRate: playing ? speed : 0
        ]
        if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func advance() {
        guard let trackIndex else { return }
        if trackIndex + 1 < tracks.count, let offset = tracks[trackIndex + 1]["startOffset"] as? Double {
            seek(offset)
        } else {
            listening.setAudible(false)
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
        if abs(position - lastJournalPosition) >= 5 { checkpoint() }
        if let state { onChange?(state) }
    }

    @discardableResult
    private func readPosition() -> Bool {
        let time = player.currentTime().seconds
        guard let trackIndex, seekTarget == nil, !finished, failure == nil,
              player.currentItem?.status == .readyToPlay, time.isFinite else { return false }
        let offset = tracks[trackIndex]["startOffset"] as? Double ?? 0
        position = min(duration, max(0, offset + time))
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

    func refresh() {
        reconnect()
        readPosition()
        publish()
    }

    private func checkpoint(completed: Bool = false) {
        guard let itemID, let sessionID = session?["sessionId"] as? String else { return }
        updateListening()
        let seconds = listening.takeSeconds()
        guard position != lastJournalPosition || seconds > 0 || completed else { return }
        journal.save(item: itemID, session: sessionID, position: position, duration: duration,
                     listened: seconds, finished: completed)
        lastJournalPosition = position
    }

    private func publish() {
        if failure != nil && cancelAcquisitionAutoplay() { return }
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
