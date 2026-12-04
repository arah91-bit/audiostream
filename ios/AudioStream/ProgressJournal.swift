import Foundation

@MainActor
final class ProgressJournal {
    private struct Change: Codable {
        let item: String
        let session: String
        let currentTime: Double
        let duration: Double
        let timeListened: Double
        let changedAt: Int64
        let finished: Bool
    }

    private let client: ServerClient
    private let listener: String
    private let file: URL
    private var changes: [String: Change]
    private var flushing = false
    var onReconciled: ((String, Double, Int64) -> Void)?

    init(client: ServerClient, listener: String) {
        self.client = client
        self.listener = listener
        file = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream")
            .appendingPathComponent(client.pairing.scope(listener))
            .appendingPathComponent("progress.json")
        changes = (try? JSONDecoder().decode([String: Change].self, from: Data(contentsOf: file))) ?? [:]
    }

    func pendingPosition(_ id: String) -> Double? { changes[id]?.currentTime }

    func save(item: String, session: String, position: Double, duration: Double, listened: Double, finished: Bool) {
        let stamp = max(Int64(Date().timeIntervalSince1970 * 1000), (changes[item]?.changedAt ?? 0) + 1)
        changes[item] = Change(item: item, session: session, currentTime: position, duration: duration,
                               timeListened: listened, changedAt: stamp, finished: finished)
        if persist() { flush() }
    }

    private func persist() -> Bool {
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(changes).write(to: file, options: .atomic)
            return true
        } catch { return false }
    }

    func flush() {
        guard !flushing else { return }
        flushing = true
        Task {
            defer { flushing = false }
            do {
                while let change = changes.values.min(by: { $0.changedAt < $1.changedAt }) {
                    let result = try await upload(change)
                    guard changes[change.item]?.changedAt == change.changedAt else { continue }
                    changes.removeValue(forKey: change.item)
                    if !persist() {
                        changes[change.item] = change
                        return
                    }
                    if result["applied"] as? Bool == false,
                       let position = result["position"] as? [String: Any],
                       let time = position["currentTime"] as? Double {
                        onReconciled?(change.item, time, change.changedAt)
                    }
                }
            } catch {
                // Keep the original timestamp for a later checkpoint or reconnect.
            }
        }
    }

    private func upload(_ change: Change) async throws -> [String: Any] {
        let item = pathSegment(change.item)
        var body: [String: Any] = ["changedAt": change.changedAt]
        let fallback = "/api/items/\(item)/progress"
        var path = fallback
        if change.finished {
            path += "/finish"
        } else {
            body["currentTime"] = change.currentTime
            body["duration"] = change.duration
            if !change.session.hasPrefix("offline-") {
                path = "/api/player/session/\(pathSegment(change.session))/sync"
                body["libraryItemId"] = change.item
                body["timeListened"] = change.timeListened
            }
        }
        var (data, response) = try await client.data("POST", path,
            body: JSONSerialization.data(withJSONObject: body), listener: listener)
        if path.hasPrefix("/api/player/"), [404, 410, 502].contains(response.statusCode) {
            (data, response) = try await client.data("POST", fallback,
                body: JSONSerialization.data(withJSONObject: body), listener: listener)
        }
        guard (200..<300).contains(response.statusCode) else {
            throw ListenerError("Could not sync listening progress")
        }
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }
}
