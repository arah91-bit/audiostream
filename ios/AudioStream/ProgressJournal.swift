import Foundation
import CoreFoundation

@MainActor
final class ProgressJournal {
    private struct UnavailableItem: Error {}

    private struct Change: Codable {
        let item: String
        let session: String
        let currentTime: Double
        let duration: Double
        let timeListened: Double
        let changedAt: Int64
        let finished: Bool
    }

    private struct Position: Codable {
        let currentTime: Double
        let changedAt: Int64
        let lastUpdate: Int64
    }

    private struct State: Codable {
        var pending: [String: Change] = [:]
        var positions: [String: Position] = [:]
        // Once an upload can have reached the server, replay its original timestamp and payload.
        var queued: [Change]?

        var changes: [Change] { (queued ?? []) + Array(pending.values) }

        func latest(_ item: String) -> Change? {
            pending[item] ?? queued?.last(where: { $0.item == item })
        }

        mutating func queue(_ change: Change) {
            queued = (queued ?? []) + [change]
        }
    }

    private let client: ServerClient
    private let listener: String
    private let file: URL
    private var state: State
    private var flushTask: Task<Void, Never>?
    private var closed = false
    var onReconciled: ((String, Double, Int64) -> Void)?

    init(client: ServerClient, listener: String) {
        self.client = client
        self.listener = listener
        file = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream")
            .appendingPathComponent(client.pairing.scope(listener))
            .appendingPathComponent("progress.json")
        let data = (try? Data(contentsOf: file)) ?? Data()
        let decoder = JSONDecoder()
        state = (try? decoder.decode(State.self, from: data))
            ?? State(pending: (try? decoder.decode([String: Change].self, from: data)) ?? [:])
    }

    static func passageTime(_ value: Any?, duration: Double) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue >= 0, number.doubleValue <= duration else { return nil }
        return number.doubleValue
    }

    func resumePosition(_ id: String, fallback: Double, offline: Bool,
                        changedAt: Int64, lastUpdate: Int64) -> Double {
        if let pending = state.latest(id), pending.changedAt >= changedAt { return pending.currentTime }
        if offline, let accepted = state.positions[id], accepted.lastUpdate >= lastUpdate,
           accepted.changedAt >= changedAt {
            return accepted.currentTime
        }
        return fallback
    }

    func save(item: String, session: String, position: Double, duration: Double, listened: Double, finished: Bool) {
        guard !closed else { return }
        let previous = max(state.latest(item)?.changedAt ?? 0, state.positions[item]?.changedAt ?? 0)
        var stamp = max(Int64(Date().timeIntervalSince1970 * 1000), previous + 1)
        var seconds = listened
        if let prior = state.pending[item] {
            if !prior.finished && prior.session == session {
                seconds += prior.timeListened
            } else {
                state.queue(prior)
            }
        }
        if finished, seconds > 0, !session.hasPrefix("offline-") {
            // The finish endpoint only marks completion. Sync the final elapsed time first.
            state.queue(Change(item: item, session: session, currentTime: position, duration: duration,
                               timeListened: seconds, changedAt: stamp, finished: false))
            seconds = 0
            stamp += 1
        }
        state.pending[item] = Change(item: item, session: session, currentTime: position, duration: duration,
                                    timeListened: seconds, changedAt: stamp, finished: finished)
        if persist(state) { flush() }
    }

    private func persist(_ next: State) -> Bool {
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(next).write(to: file, options: .atomic)
            return true
        } catch { return false }
    }

    func close() {
        closed = true
        flushTask?.cancel()
    }

    @discardableResult
    func flush() -> Task<Void, Never>? {
        guard !closed, !state.changes.isEmpty else { return nil }
        if let flushTask { return flushTask }
        let task = Task {
            defer { flushTask = nil }
            do {
                var unavailable = Set<String>()
                while let change = state.changes.lazy.filter({ !unavailable.contains($0.item) })
                    .min(by: { $0.changedAt < $1.changedAt }) {
                    if state.pending[change.item]?.changedAt == change.changedAt {
                        var next = state
                        next.pending.removeValue(forKey: change.item)
                        next.queue(change)
                        guard persist(next) else { return }
                        state = next
                    }
                    let result: [String: Any]
                    do {
                        result = try await upload(change)
                    } catch is UnavailableItem {
                        // Retry this book next time without blocking other books on this pass.
                        unavailable.insert(change.item)
                        continue
                    }
                    try Task.checkCancellation()
                    guard let position = result["position"] as? [String: Any],
                          let time = position["currentTime"] as? Double, time.isFinite,
                          let updated = position["lastUpdate"] as? Int64,
                          let stamp = result["changedAt"] as? Int64 else {
                        throw ListenerError("AudioStream returned an invalid listening position")
                    }
                    let resume = position["isFinished"] as? Bool == true ? change.duration : time
                    var next = state
                    next.queued?.removeAll { $0.item == change.item && $0.changedAt == change.changedAt }
                    next.positions[change.item] = Position(currentTime: resume, changedAt: stamp, lastUpdate: updated)
                    guard persist(next) else { return }
                    state = next
                    if next.latest(change.item) == nil, result["applied"] as? Bool == false {
                        onReconciled?(change.item, resume, change.changedAt)
                    }
                }
            } catch {
                // Keep the original timestamp for a later checkpoint or reconnect.
            }
        }
        flushTask = task
        return task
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
        // The progress API also returns 502 when a library item has disappeared.
        if [403, 404, 410, 502].contains(response.statusCode) { throw UnavailableItem() }
        guard (200..<300).contains(response.statusCode) else {
            throw ListenerError("Could not sync listening progress")
        }
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }
}
