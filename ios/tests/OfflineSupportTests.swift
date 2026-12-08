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
        "libraryItemId": "book", "chapters": [], "tracks": [["ino": "audio"]]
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
        try await checkDownload(client, other: ServerClient(other))
        try await checkWeakValidator(client)
        await checkJournal(client, other: ServerClient(other))
        await checkRewindAfterReconnect(client)
        try await checkListeningAfterReconnect(client)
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
        precondition(downloads.localTrack("book", index: 0, pathExtension: "m4b") == nil)

        let restored = Downloads(client: client, listener: "alice")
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
        invalid = false
        _ = try await restored.save(session)
        let completed = restored.localTrack("book", index: 0, pathExtension: "m4b")!
        let written = try Data(contentsOf: completed)
        precondition(written == prefix + suffix)
        precondition(Downloads(client: client, listener: "bob").list().isEmpty)
        precondition(Downloads(client: other, listener: "alice").list().isEmpty)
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
        let completed = restored.localTrack("weak-validator", index: 0, pathExtension: "m4b")!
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

    private static func position(_ journal: ProgressJournal) -> Double {
        journal.resumePosition("book", fallback: 1, offline: true, changedAt: 0, lastUpdate: 0)
    }
}
