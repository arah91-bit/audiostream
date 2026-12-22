import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@MainActor
final class ServerClient {
    let pairing: Pairing
    var sendDownload: (([String: String]) throws -> (Data, Int, [String: String]))?
    var finishDownload: (([String: String]) throws -> Void)?
    var sendProgress: ((String, Data?) throws -> (Data, Int))?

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
        let (data, status) = try sendProgress(path, body)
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
        await checkRewindAfterReconnect(client)
        try await checkListeningAfterReconnect(client)
    }

    private static func checkReader() {
        for (method, path) in [
            ("GET", "/api/ebooks"), ("POST", "/api/ebooks"),
            ("GET", "/api/ebooks/attached?itemId=book"),
            ("GET", "/api/ebooks/chapters?id=abs%3A%3Abook%2Fvolume"),
            ("POST", "/api/ebooks/retry?id=book"), ("POST", "/api/passages/checkpoint"),
            ("POST", "/api/passages/resolve")
        ] {
            precondition(ReaderEndpoint(method: method, path: path) == .json)
        }
        let image = "/api/ebooks/image?id=abs%3Abook&chapter=0&index=12"
        precondition(ReaderEndpoint(method: "GET", path: image) == .image)
        precondition(ReaderEndpoint(method: "GET", path: "/api/ebooks/file?id=a") == .pdf)
        for (method, path) in [
            ("DELETE", "/api/ebooks"), ("GET", "/api/ebooks/owner"),
            ("GET", "/api/passages/resolve"), ("POST", "/api/passages/other"),
            ("POST", image), ("GET", image + "&index=1"), ("GET", image + "0000"),
            ("GET", image + "#bad"), ("GET", image + "&url=other"), ("GET", image + "x"),
            ("GET", "/api/ebooks/file?id="), ("POST", "/api/ebooks/file?id=a"),
            ("GET", "/api/ebooks/file?id=a&id=b"), ("GET", "/api/ebooks/../admin?id=a"),
            ("GET", "https://other.example/api/ebooks/file?id=a")
        ] {
            precondition(ReaderEndpoint(method: method, path: path) == nil)
        }
        precondition(ReaderEndpoint.json.accepts(status: 202, mime: "application/json"))
        precondition(ReaderEndpoint.json.accepts(status: 401, mime: "application/json"))
        precondition(!ReaderEndpoint.json.accepts(status: 200, mime: "text/html"))
        precondition(ReaderEndpoint.pdf.accepts(status: 200, mime: "application/pdf"))
        precondition(!ReaderEndpoint.pdf.accepts(status: 206, mime: "application/pdf"))
        precondition(!ReaderEndpoint.pdf.accepts(status: 200, mime: "application/epub+zip"))
        precondition(ReaderEndpoint.image.accepts(status: 200, mime: "image/jpeg"))
        precondition(!ReaderEndpoint.image.accepts(status: 404, mime: "image/jpeg"))
        precondition(!ReaderEndpoint.image.accepts(status: 200, mime: "image/svg+xml"))
        precondition(ReaderEndpoint.validPrefix(Data("%PDF-1.4".utf8), mime: "application/pdf"))
        precondition(ReaderEndpoint.validPrefix(Data("RIFF1234WEBP".utf8), mime: "image/webp"))
        precondition(!ReaderEndpoint.validPrefix(Data("<html>".utf8), mime: "application/pdf"))
        precondition(!ReaderEndpoint.validPrefix(Data("<svg>".utf8), mime: "image/png"))

        precondition(ProgressJournal.passageTime(0, duration: 100) == 0)
        precondition(ProgressJournal.passageTime(12.5, duration: 100) == 12.5)
        for value: Any in [false, true, NSNull(), "12", -1, 101, Double.infinity, Double.nan] {
            precondition(ProgressJournal.passageTime(value, duration: 100) == nil)
        }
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
        var handoff = session
        handoff["passageTime"] = 0
        _ = try await restored.save(handoff)
        precondition(restored.manifest("book")?["passageTime"] == nil)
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
        let offline = ProgressJournal(client: client, listener: "alice")
        offline.save(item: "book", session: "offline-book", position: 25, duration: 100,
                     listened: 20, finished: false)
        await offline.flush()?.value
        offline.close()

        let restored = ProgressJournal(client: client, listener: "alice")
        precondition(position(restored) == 25)
        client.sendProgress = { _, data in
            let sent = try JSONSerialization.jsonObject(with: data!) as! [String: Any]
            precondition(sent["currentTime"] as? Double == 25)
            let changedAt = sent["changedAt"] as! Int64 + 1
            let result: [String: Any] = [
                "applied": false, "changedAt": changedAt,
                "position": ["currentTime": 12, "lastUpdate": changedAt, "isFinished": false]
            ]
            return (try JSONSerialization.data(withJSONObject: result), 200)
        }
        await restored.flush()?.value
        restored.close()

        let acknowledged = ProgressJournal(client: client, listener: "alice")
        precondition(acknowledged.flush() == nil)
        precondition(position(acknowledged) == 12)
        precondition(position(ProgressJournal(client: client, listener: "bob")) == 1)
        precondition(position(ProgressJournal(client: other, listener: "alice")) == 1)
    }

    private static func checkRewindAfterReconnect(_ client: ServerClient) async {
        let journal = ProgressJournal(client: client, listener: "alice")
        var rewindAt: Int64 = 0
        client.sendProgress = { path, body in
            precondition(path == "/api/player/session/rewind-session/sync")
            let sent = try JSONSerialization.jsonObject(with: body!) as! [String: Any]
            precondition(sent["currentTime"] as? Double == 10)
            rewindAt = sent["changedAt"] as! Int64
            throw URLError(.networkConnectionLost)
        }
        journal.save(item: "rewind", session: "rewind-session", position: 10, duration: 100,
                     listened: 0, finished: false)
        await journal.flush()?.value
        journal.close()
        precondition(rewindAt > 0)

        let restored = ProgressJournal(client: client, listener: "alice")
        precondition(restored.resumePosition("rewind", fallback: 85, offline: false,
                                            changedAt: rewindAt - 1, lastUpdate: rewindAt - 1) == 10)
        precondition(restored.resumePosition("rewind", fallback: 80, offline: false,
                                            changedAt: rewindAt + 1, lastUpdate: rewindAt + 1) == 80)
        client.sendProgress = { path, body in
            precondition(path == "/api/player/session/rewind-session/sync")
            let sent = try JSONSerialization.jsonObject(with: body!) as! [String: Any]
            precondition(sent["currentTime"] as? Double == 10 && sent["changedAt"] as? Int64 == rewindAt)
            let result: [String: Any] = [
                "applied": true, "changedAt": rewindAt,
                "position": ["currentTime": 10, "lastUpdate": rewindAt, "isFinished": false]
            ]
            return (try JSONSerialization.data(withJSONObject: result), 200)
        }
        await restored.flush()?.value
        precondition(restored.flush() == nil)
    }

    private static func checkListeningAfterReconnect(_ client: ServerClient) async throws {
        client.sendProgress = nil
        let journal = ProgressJournal(client: client, listener: "alice")
        journal.save(item: "stream", session: "session", position: 5, duration: 20,
                     listened: 5, finished: false)
        await journal.flush()?.value
        journal.save(item: "stream", session: "session", position: 12, duration: 20,
                     listened: 7, finished: false)
        journal.save(item: "stream", session: "session", position: 20, duration: 20,
                     listened: 8, finished: true)
        await journal.flush()?.value
        journal.close()

        let restored = ProgressJournal(client: client, listener: "alice")
        var listened = 0.0
        var markedFinished = false
        client.sendProgress = { path, body in
            let sent = try JSONSerialization.jsonObject(with: body!) as! [String: Any]
            let changedAt = sent["changedAt"] as! Int64
            if path == "/api/items/stream/progress/finish" {
                precondition(listened == 20, "Finishing discarded part of the native listening total")
                markedFinished = true
            } else {
                precondition(path == "/api/player/session/session/sync" && !markedFinished)
                listened += sent["timeListened"] as! Double
            }
            let result: [String: Any] = [
                "applied": true, "changedAt": changedAt,
                "position": ["currentTime": sent["currentTime"] ?? 20,
                             "lastUpdate": changedAt, "isFinished": markedFinished]
            ]
            return (try JSONSerialization.data(withJSONObject: result), 200)
        }
        await restored.flush()?.value
        precondition(markedFinished && restored.flush() == nil)
    }

    private static func checkIndependentUploads(_ client: ServerClient) async {
        let journal = ProgressJournal(client: client, listener: "alice")
        var attempts: [Double] = []
        var retry = false
        client.sendProgress = { _, data in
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
        journal.resumePosition("book", fallback: 1, offline: true, changedAt: 0, lastUpdate: 0)
    }
}
