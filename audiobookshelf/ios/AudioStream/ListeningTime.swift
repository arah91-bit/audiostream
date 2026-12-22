import Foundation

struct ListeningTime {
    private let clock: () -> TimeInterval
    private var startedAt: TimeInterval?
    private var pendingSeconds: TimeInterval = 0

    init(clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.clock = clock
    }

    mutating func setAudible(_ audible: Bool) {
        if audible {
            if startedAt == nil { startedAt = clock() }
        } else if let startedAt {
            pendingSeconds += clock() - startedAt
            self.startedAt = nil
        }
    }

    mutating func takeSeconds() -> TimeInterval {
        if let startedAt {
            let now = clock()
            pendingSeconds += now - startedAt
            self.startedAt = now
        }
        let seconds = pendingSeconds
        pendingSeconds = 0
        return seconds
    }
}
