import Foundation

@MainActor
final class OfflineState {
    private let file: URL
    private let allowed: Set<String>
    private(set) var values: [String: String]

    init(pairing: Pairing, listener: String) {
        let file = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream")
            .appendingPathComponent(pairing.scope(listener))
            .appendingPathComponent("offline.json")
        self.file = file
        allowed = [
            "audiostream:offline:last-user",
            "audiostream:offline:reading-time:" + listener,
            "audiostream:offline:snapshot:" + listener,
            "audiostream:offline:bookmarks:" + listener,
            "audiostream:offline:mutations:" + listener
        ]
        values = (try? JSONDecoder().decode([String: String].self, from: Data(contentsOf: file))) ?? [:]
    }

    func save(key: String, value: String) throws {
        guard allowed.contains(key), value.utf8.count <= 8 * 1024 * 1024 else {
            throw ListenerError("Invalid offline state")
        }
        var next = values
        next[key] = value
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(next).write(to: file, options: .atomic)
        values = next
    }
}
