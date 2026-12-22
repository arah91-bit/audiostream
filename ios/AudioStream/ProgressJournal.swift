import Foundation

/// Elapsed listening time excludes seeks, loading and buffering.
struct PlaybackClock {
    private var last: (time: Double, position: Double, rate: Double)?
    private(set) var pending: Double = 0

    mutating func start(_ position: Double, rate: Double, now: Double = ProcessInfo.processInfo.systemUptime) {
        last = (now, position, rate)
    }

    mutating func sample(_ position: Double, now: Double = ProcessInfo.processInfo.systemUptime) {
        guard let last, last.rate > 0 else { return }
        pending += max(0, min(now - last.time, (position - last.position) / last.rate))
        start(position, rate: last.rate, now: now)
    }

    mutating func suspend() { last = nil }
    mutating func saved() { pending = 0 }
}

struct ResumePosition {
    var currentTime: Double
    let changedAt: Int64
    var readAlong = false

    func mirroring(time: Double, changedAt stamp: Int64) -> ResumePosition? {
        // Zero is an explicit Read Along jump, before any new listening activity.
        guard time.isFinite, time >= 0, stamp >= 0, stamp < (1 << 53),
              stamp == 0 || stamp >= changedAt else { return nil }
        return ResumePosition(currentTime: time, changedAt: max(changedAt, stamp), readAlong: stamp == 0)
    }
}

@MainActor
final class ProgressJournal {
    private struct UnavailableItem: Error {}

    private struct Interval: Codable {
        let changedAt: Int64
        let seconds: Double
    }

    private struct Change: Codable {
        let item: String
        let session: String
        let currentTime: Double
        let duration: Double
        let timeListened: Double
        let listening: [Interval]?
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

    func localPosition(_ id: String) -> [String: Any] {
        if let change = state.pending[id] {
            return ["currentTime": change.currentTime, "changedAt": change.changedAt]
        }
        if let saved = state.positions[id] {
            return ["currentTime": saved.currentTime, "changedAt": saved.changedAt]
        }
        return [:]
    }

    func resumePosition(_ id: String, fallback: Double, offline: Bool,
                        changedAt: Int64, lastUpdate: Int64, readAlong: Bool = false) -> ResumePosition {
        if readAlong { return ResumePosition(currentTime: fallback, changedAt: changedAt, readAlong: true) }
        if let pending = state.pending[id], pending.changedAt >= changedAt {
            return ResumePosition(currentTime: pending.currentTime, changedAt: pending.changedAt)
        }
        if offline, let accepted = state.positions[id], accepted.lastUpdate >= lastUpdate,
           accepted.changedAt >= changedAt {
            return ResumePosition(currentTime: accepted.currentTime, changedAt: accepted.changedAt)
        }
        return ResumePosition(currentTime: fallback, changedAt: changedAt)
    }

    @discardableResult
    func save(item: String, session: String, position: Double, duration: Double, listened: Double,
              finished: Bool, previousActivity: Int64 = 0) -> Int64? {
        guard !closed else { return nil }
        let previous = max(state.pending[item]?.changedAt ?? 0, state.positions[item]?.changedAt ?? 0, previousActivity)
        guard previous < (1 << 53) - 1 else { return nil }
        let stamp = max(Int64(Date().timeIntervalSince1970 * 1000), previous + 1)
        var listening = state.pending[item]?.listening ?? []
        if let old = state.pending[item], old.listening == nil, old.timeListened > 0 {
            listening.append(Interval(changedAt: old.changedAt, seconds: old.timeListened))
        }
        if listened > 0 { listening.append(Interval(changedAt: stamp, seconds: listened)) }
        state.pending[item] = Change(item: item, session: session, currentTime: position, duration: duration,
                                    timeListened: listened, listening: listening, changedAt: stamp, finished: finished)
        if persist(state) { flush() }
        return stamp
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
        guard !closed, !state.pending.isEmpty else { return nil }
        if let flushTask { return flushTask }
        let task = Task {
            defer { flushTask = nil }
            do {
                var unavailable = Set<String>()
                while let change = state.pending.values.lazy.filter({ !unavailable.contains($0.item) })
                    .min(by: { $0.changedAt < $1.changedAt }) {
                    let result: [String: Any]
                    do {
                        result = try await upload(change)
                    } catch is UnavailableItem {
                        // Retry this book next time without blocking other books on this pass.
                        unavailable.insert(change.item)
                        continue
                    }
                    try Task.checkCancellation()
                    guard state.pending[change.item]?.changedAt == change.changedAt else { continue }
                    guard let position = result["position"] as? [String: Any],
                          let time = position["currentTime"] as? Double, time.isFinite,
                          let updated = position["lastUpdate"] as? Int64,
                          let stamp = result["changedAt"] as? Int64 else {
                        throw ListenerError("AudioStream returned an invalid listening position")
                    }
                    let resume = position["isFinished"] as? Bool == true ? change.duration : time
                    var next = state
                    next.pending.removeValue(forKey: change.item)
                    next.positions[change.item] = Position(currentTime: resume, changedAt: stamp, lastUpdate: updated)
                    guard persist(next) else { return }
                    state = next
                    if result["applied"] as? Bool == false {
                        onReconciled?(change.item, resume, stamp)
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
        var remaining = ArraySlice(change.listening ?? [])
        while remaining.count > 256 {
            _ = try await upload(change, intervals: remaining.prefix(256))
            remaining = remaining.dropFirst(256)
        }
        return try await upload(change, intervals: remaining)
    }

    private func upload(_ change: Change, intervals: ArraySlice<Interval>) async throws -> [String: Any] {
        let item = pathSegment(change.item)
        var body: [String: Any] = ["changedAt": change.changedAt, "timeListened": change.timeListened]
        if !intervals.isEmpty {
            body["listening"] = intervals.map { event -> [String: Any] in
                ["changedAt": event.changedAt, "seconds": event.seconds]
            }
        }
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
