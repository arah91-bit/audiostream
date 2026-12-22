import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@MainActor
final class ServerClient {
    let pairing: Pairing
    var sendDownload: (([String: String]) throws -> (Data, Int, [String: String]))?
    var finishDownload: (([String: String]) throws -> Void)?
    var sendProgress: ((Data?) throws -> (Data, Int))?

    init(_ pairing: Pairing) { self.pairing = pairing }

    func transfer(_ path: String, listener: String, headers: [String: String] = [:],
                  response: (HTTPURLResponse) throws -> Void, chunk: (Data) throws -> Void) async throws {
        guard let sendDownload else { throw URLError(.notConnectedToInternet) }
        let (data, status, fields) = try sendDownload(headers)
        let result = HTTPURLResponse(url: try pairing.endpoint(path), statusCode: status,
                                     httpVersion: nil, headerFields: fields)!
        try response(result)
        try chunk(data)
        try finishDownload?(headers)
    }

    func data(_ method: String, _ path: String, body: Data? = nil, listener: String? = nil)
        async throws -> (Data, HTTPURLResponse) {
        guard let sendProgress else { throw URLError(.notConnectedToInternet) }
        let (data, status) = try sendProgress(body)
        let response = HTTPURLResponse(url: try pairing.endpoint(path), statusCode: status,
                                       httpVersion: nil, headerFields: nil)!
        return (data, response)
    }
}

@main
@MainActor
struct OfflineSupportTests {
    private static let chunk = 4 * 1024 * 1024
    private static let session: [String: Any] = [
        "libraryItemId": "book", "duration": 100.0, "chapters": [], "tracks": [["ino": "audio"]]
    ]

    static func main() async throws {
        let server = try Pairing("https://offline-tests-\(UUID().uuidString).example")
        let other = try Pairing("https://offline-tests-\(UUID().uuidString).example")
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream")
        defer {
            for (pairing, listener) in [(server, "alice"), (server, "bob"), (other, "alice")] {
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(pairing.scope(listener)))
            }
        }
        let client = ServerClient(server)
        checkReader()
        try await checkDownload(client, other: ServerClient(other))
        try await checkWeakValidator(client)
        await checkJournal(client, other: ServerClient(other))
        await checkIndependentUploads(client)
    }

    private static func checkReader() {
        let chapters = "/api/ebooks/chapters?id=abs%3A%3Abook%2Fvolume"
        let file = "/api/ebooks/file?id=book"
        precondition(ReaderEndpoint(method: "GET", path: chapters) == .chapters)
        precondition(ReaderEndpoint(method: "GET", path: file) == .pdf)
        for path in [chapters, file] {
            precondition(ReaderEndpoint(method: "POST", path: path) == nil)
            precondition(ReaderEndpoint(method: "GET", path: path + "&id=other") == nil)
            precondition(ReaderEndpoint(method: "GET", path: path + "#fragment") == nil)
            precondition(ReaderEndpoint(method: "GET", path: "https://other.example" + path) == nil)
        }
        precondition(ReaderEndpoint(method: "GET", path: "/api/ebooks/file?id=") == nil)
        precondition(ReaderEndpoint(method: "GET", path: "/api/ebooks/owner?id=book") == nil)
        precondition(ReaderEndpoint.chapters.accepts(status: 200, mime: "application/json"))
        precondition(!ReaderEndpoint.chapters.accepts(status: 200, mime: "text/html"))
        precondition(ReaderEndpoint.pdf.accepts(status: 200, mime: "application/pdf"))
        precondition(!ReaderEndpoint.pdf.accepts(status: 206, mime: "application/pdf"))
        precondition(!ReaderEndpoint.pdf.accepts(status: 200, mime: "application/epub+zip"))
    }

    private static func checkDownload(_ client: ServerClient, other: ServerClient) async throws {
        let prefix = Data(repeating: 7, count: chunk)
        let suffix = Data([8, 9])
        let total = chunk + suffix.count
        var firstRequest = true
        let downloads = Downloads(client: client, listener: "alice")
        client.sendDownload = { headers in
            if firstRequest {
                firstRequest = false
                precondition(headers == ["Range": "bytes=0-\(chunk - 1)"])
                return (prefix, 206, ["Content-Range": "bytes 0-\(chunk - 1)/\(total)", "ETag": "\"audio\""])
            }
            precondition(downloads.progress("book") > 1 && downloads.progress("book") < 100)
            throw URLError(.networkConnectionLost)
        }
        do {
            _ = try await downloads.save(session)
            preconditionFailure("Published an interrupted download")
        } catch URLError.networkConnectionLost {}
        precondition(downloads.manifest("book") == nil)
        precondition(downloads.localTrack(session, index: 0) == nil)

        let restored = Downloads(client: client, listener: "alice")
        var streaming = session
        streaming["sessionId"] = "live"
        streaming["tracks"] = [["ino": "audio", "mimeType": "audio/mpeg"]]
        var handoffs: [URL] = []
        restored.onCompleted = { item in
            precondition(item == "book")
            handoffs.append(restored.localTrack(streaming, index: 0)!)
        }
        var invalid = true
        client.sendDownload = { headers in
            precondition(headers == ["Range": "bytes=\(chunk)-\(2 * chunk - 1)", "If-Range": "\"audio\""])
            let start = invalid ? chunk - 1 : chunk
            return (suffix, 206, ["Content-Range": "bytes \(start)-\(total - 1)/\(total)", "ETag": "\"audio\""])
        }
        do {
            _ = try await restored.save(session)
            preconditionFailure("Accepted an invalid resumed range")
        } catch is ListenerError {}
        precondition(restored.manifest("book") == nil)
        precondition(handoffs.isEmpty)
        invalid = false
        _ = try await restored.save(session)
        restored.onCompleted = nil
        let completed = restored.localTrack(session, index: 0)!
        precondition(handoffs == [completed])
        streaming["tracks"] = [["ino": "replacement"]]
        precondition(restored.localTrack(streaming, index: 0) == nil)
        streaming["playbackMethod"] = "hls"
        streaming["tracks"] = [["ino": "transcode-session"]]
        precondition(restored.matchingTracks(streaming)?.first?["ino"] as? String == "audio")
        precondition(restored.localTrack(streaming, index: 0) == completed)
        streaming["duration"] = 101.0
        precondition(restored.matchingTracks(streaming) == nil)
        let written = try Data(contentsOf: completed)
        precondition(written == prefix + suffix)
        precondition(Downloads(client: client, listener: "bob").list().isEmpty)
        precondition(Downloads(client: other, listener: "alice").list().isEmpty)

        // A manifest may survive a truncated file. Do not switch a live stream to it.
        try Data([7]).write(to: completed)
        precondition(restored.localTrack(session, index: 0) == nil, "Accepted truncated audio")
        precondition(restored.list().isEmpty)
        client.sendDownload = { _ in
            (Data([1, 2]), 206, ["Content-Range": "bytes 0-1/2"])
        }
        _ = try await restored.save(session)
        let repaired = try Data(contentsOf: restored.localTrack(session, index: 0)!)
        precondition(repaired == Data([1, 2]))
        var replacement = session
        replacement["tracks"] = [["ino": "audio", "sizeBytes": 3]]
        precondition(restored.localTrack(replacement, index: 0) == nil)
    }

    private static func checkWeakValidator(_ client: ServerClient) async throws {
        var fallbackSession = session
        fallbackSession["libraryItemId"] = "weak-validator"
        let oldPrefix = Data(repeating: 7, count: chunk)
        let replacement = Data(repeating: 6, count: chunk) + Data([1, 2])
        let total = replacement.count
        let downloads = Downloads(client: client, listener: "alice")
        client.sendDownload = { headers in
            if headers["Range"] != nil {
                return (oldPrefix, 206, ["Content-Range": "bytes 0-\(chunk - 1)/\(total)", "ETag": "W/\"audio\""])
            }
            return (oldPrefix, 200, ["Content-Length": String(total)])
        }
        client.finishDownload = { headers in
            if headers["Range"] == nil { throw URLError(.networkConnectionLost) }
        }
        do {
            _ = try await downloads.save(fallbackSession)
            preconditionFailure("Published a truncated full replay")
        } catch URLError.networkConnectionLost {}
        precondition(downloads.manifest("weak-validator") == nil)

        let restored = Downloads(client: client, listener: "alice")
        client.sendDownload = { headers in
            precondition(headers.isEmpty)
            return (replacement, 200, ["Content-Length": String(total)])
        }
        client.finishDownload = nil
        _ = try await restored.save(fallbackSession)
        let completed = restored.localTrack(fallbackSession, index: 0)!
        let written = try Data(contentsOf: completed)
        precondition(written == replacement)
    }

    private static func checkJournal(_ client: ServerClient, other: ServerClient) async {
        var clock = PlaybackClock()
        clock.start(10, rate: 2, now: 0)
        clock.sample(20, now: 5)
        clock.sample(20, now: 60)
        clock.suspend()
        clock.sample(95, now: 70)
        clock.start(95, rate: 0.5, now: 71)
        clock.sample(96, now: 73)
        precondition(clock.pending == 7)

        let offline = ProgressJournal(client: client, listener: "alice")
        offline.save(item: "book", session: "offline-book", position: 5, duration: 100,
                     listened: 4, finished: false)
        offline.save(item: "book", session: "offline-book", position: 25, duration: 100,
                     listened: 20, finished: false)
        await offline.flush()?.value
        offline.close()

        let restored = ProgressJournal(client: client, listener: "alice")
        precondition(position(restored) == 25)
        let passage = restored.resumePosition("book", fallback: 0, offline: true, changedAt: 1,
                                             lastUpdate: 1, readAlong: true)
        precondition(passage.currentTime == 0 && passage.readAlong, "A pending upload displaced an explicit passage")
        precondition(position(restored) == 25, "Opening a passage rewrote pending progress")
        let mirrored = passage.mirroring(time: 14, changedAt: 5)!
        precondition(mirrored.currentTime == 14 && mirrored.changedAt == 5 && !mirrored.readAlong)
        precondition(mirrored.mirroring(time: 42, changedAt: 4) == nil)
        let jump = mirrored.mirroring(time: 0, changedAt: 0)!
        precondition(jump.currentTime == 0 && jump.changedAt == 5 && jump.readAlong)
        precondition(jump.mirroring(time: 2, changedAt: -1) == nil)
        precondition(jump.mirroring(time: 2, changedAt: Int64.max) == nil)
        precondition(jump.mirroring(time: .nan, changedAt: 6) == nil)
        var acceptedAt: Int64?
        restored.onReconciled = { _, _, stamp in acceptedAt = stamp }
        client.sendProgress = { data in
            let sent = try JSONSerialization.jsonObject(with: data!) as! [String: Any]
            precondition(sent["currentTime"] as? Double == 25)
            let activity = sent["listening"] as! [[String: Any]]
            precondition(activity.map { $0["seconds"] as! Double } == [4, 20])
            let changedAt = sent["changedAt"] as! Int64 + 1
            let result: [String: Any] = [
                "applied": false, "changedAt": changedAt,
                "position": ["currentTime": 12, "lastUpdate": changedAt, "isFinished": false]
            ]
            return (try JSONSerialization.data(withJSONObject: result), 200)
        }
        await restored.flush()?.value
        precondition(acceptedAt == restored.localPosition("book")["changedAt"] as? Int64)
        restored.close()

        let acknowledged = ProgressJournal(client: client, listener: "alice")
        precondition(acknowledged.flush() == nil)
        precondition(position(acknowledged) == 12)
        precondition(position(ProgressJournal(client: client, listener: "bob")) == 1)
        precondition(position(ProgressJournal(client: other, listener: "alice")) == 1)
    }

    private static func checkIndependentUploads(_ client: ServerClient) async {
        let journal = ProgressJournal(client: client, listener: "alice")
        var attempts: [Double] = []
        var retry = false
        client.sendProgress = { data in
            let sent = try JSONSerialization.jsonObject(with: data!) as! [String: Any]
            let time = sent["currentTime"] as! Double
            let stamp = sent["changedAt"] as! Int64
            attempts.append(time)
            // Simulate an item removed from the library while this device was offline.
            if !retry && attempts.first == time { return (Data(), 502) }
            let result: [String: Any] = [
                "applied": true, "changedAt": stamp,
                "position": ["currentTime": time, "lastUpdate": stamp, "isFinished": false]
            ]
            return (try JSONSerialization.data(withJSONObject: result), 200)
        }
        journal.save(item: "first", session: "offline-first", position: 5, duration: 100,
                     listened: 5, finished: false)
        journal.save(item: "second", session: "offline-second", position: 10, duration: 100,
                     listened: 10, finished: false)
        await journal.flush()?.value
        journal.close()
        precondition(attempts.sorted() == [5, 10], "One unavailable book blocked another upload")

        let unavailable = attempts[0]
        attempts = []
        retry = true
        let restored = ProgressJournal(client: client, listener: "alice")
        await restored.flush()?.value
        precondition(attempts == [unavailable])
        precondition(restored.flush() == nil)
        restored.close()
    }

    private static func position(_ journal: ProgressJournal) -> Double {
        journal.resumePosition("book", fallback: 1, offline: true, changedAt: 0, lastUpdate: 0).currentTime
    }
}
