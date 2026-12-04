import AVFoundation
import Foundation
import UniformTypeIdentifiers

@MainActor
final class Player {
    private let client: ServerClient
    private let downloads: Downloads
    private let journal: ProgressJournal
    private let player = AVPlayer()
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var itemObservation: NSKeyValueObservation?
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
    private var lastJournalPosition: Double = 0
    private var lastJournalTime = Date()
    private var operation = 0
    var onChange: (([String: Any]) -> Void)?

    init(client: ServerClient, downloads: Downloads) {
        self.client = client
        self.downloads = downloads
        journal = ProgressJournal(client: client, listener: downloads.listener)
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
                                                       queue: .main) { [weak self] time in
            Task { @MainActor in self?.tick(time) }
        }
        journal.onReconciled = { [weak self] item, time, _ in
            guard let self, self.itemID == item, self.position == self.lastJournalPosition else { return }
            self.lastJournalPosition = time
            self.seek(time)
        }
        journal.flush()
    }

    deinit {
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    }

    var state: [String: Any]? {
        guard let itemID, let session else { return nil }
        return ["itemId": itemID, "position": position, "playing": wantsPlay && failure == nil,
                "finished": finished, "error": failure as Any? ?? NSNull(), "session": session]
    }

    func open(_ manifest: [String: Any], autoPlay: Bool) {
        guard let id = manifest["libraryItemId"] as? String,
              let tracks = manifest["tracks"] as? [[String: Any]], !tracks.isEmpty,
              let duration = manifest["duration"] as? Double, duration.isFinite, duration > 0 else { return }
        if session?["sessionId"] as? String == manifest["sessionId"] as? String && itemID == id { return }
        stop()
        itemID = id
        session = manifest
        self.tracks = tracks
        self.duration = duration
        let serverPosition = manifest["currentTime"] as? Double ?? 0
        // The journal is account scoped and survives an interrupted upload.
        let resume = journal.pendingPosition(id) ?? serverPosition
        lastJournalPosition = min(duration, max(0, resume))
        lastJournalTime = Date()
        wantsPlay = autoPlay
        seek(lastJournalPosition)
    }

    func control(item: String, command: String, value: Double) {
        guard item == itemID else { return }
        switch command {
        case "play":
            if finished { seek(0) }
            wantsPlay = true
            if failure != nil { trackIndex = nil; seek(position) }
            else if seekTarget == nil { startAudio() }
        case "pause":
            wantsPlay = false
            player.pause()
            checkpoint()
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

    func stop() {
        checkpoint()
        operation += 1
        wantsPlay = false
        player.pause()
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
    }

    private func seek(_ time: Double) {
        guard let itemID, !tracks.isEmpty else { return }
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
            let pathExtension = Downloads.fileExtension(track)
            let url = downloads.localTrack(itemID, index: index, pathExtension: pathExtension)
            let offline = (session?["sessionId"] as? String)?.hasPrefix("offline-") == true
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

    private func startAudio() {
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playback, mode: .spokenAudio)
            try audio.setActive(true)
            player.rate = speed
        } catch {
            failure = "Could not activate audio playback."
            wantsPlay = false
        }
    }

    private func advance() {
        guard let trackIndex else { return }
        if trackIndex + 1 < tracks.count, let offset = tracks[trackIndex + 1]["startOffset"] as? Double {
            seek(offset)
        } else {
            finished = true
            wantsPlay = false
            position = duration
            checkpoint(completed: true)
            publish()
        }
    }

    private func tick(_ time: CMTime) {
        guard let trackIndex, seekTarget == nil, !finished, failure == nil,
              wantsPlay, time.seconds.isFinite else { return }
        let offset = tracks[trackIndex]["startOffset"] as? Double ?? 0
        position = min(duration, offset + time.seconds)
        if sleepAt.map({ $0 <= Date() }) == true || sleepChapter.map({ $0 <= position }) == true {
            sleepAt = nil
            sleepChapter = nil
            if let itemID { control(item: itemID, command: "pause", value: 0) }
        }
        if abs(position - lastJournalPosition) >= 5 { checkpoint() }
        publish()
    }

    func checkpoint(completed: Bool = false) {
        guard let itemID, position != lastJournalPosition || completed,
              let sessionID = session?["sessionId"] as? String else { return }
        let now = Date()
        journal.save(item: itemID, session: sessionID, position: position, duration: duration,
                     listened: wantsPlay ? max(0, now.timeIntervalSince(lastJournalTime)) : 0, finished: completed)
        lastJournalPosition = position
        lastJournalTime = now
    }

    private func publish() { if let state { onChange?(state) } }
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

struct AudioRange {
    let first: Int64
    let last: Int64
    let total: Int64

    init?(_ value: String) {
        let parts = value.split(whereSeparator: { " -/".contains($0) })
        guard parts.count == 4, parts[0] == "bytes",
              let first = Int64(parts[1]), let last = Int64(parts[2]), let total = Int64(parts[3]),
              first >= 0, first <= last, last < total else { return nil }
        self.first = first
        self.last = last
        self.total = total
    }
}
