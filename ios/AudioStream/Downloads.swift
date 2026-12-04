import Foundation

@MainActor
final class Downloads {
    let client: ServerClient
    let listener: String
    private let directory: URL
    private let files = FileManager.default
    private var active: [String: Int] = [:]

    init(client: ServerClient, listener: String) {
        self.client = client
        self.listener = listener
        directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream", isDirectory: true)
            .appendingPathComponent(client.pairing.scope(listener), isDirectory: true)
    }

    private func folder(_ id: String) -> URL { directory.appendingPathComponent(Pairing.digest(id), isDirectory: true) }

    func localTrack(_ id: String, index: Int, pathExtension: String) -> URL? {
        let file = trackURL(id, index: index, pathExtension: pathExtension)
        return manifest(id) != nil && files.fileExists(atPath: file.path) ? file : nil
    }

    private func trackURL(_ id: String, index: Int, pathExtension: String) -> URL {
        let safe = pathExtension.range(of: "^[a-zA-Z0-9]{1,8}$", options: .regularExpression) != nil
        return folder(id).appendingPathComponent("track-\(index)." + (safe ? pathExtension : "m4b"))
    }

    func manifest(_ id: String) -> [String: Any]? {
        readRecord(folder(id))?["session"] as? [String: Any]
    }

    func list() -> [[String: Any]] {
        let folders = (try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return folders.compactMap(readRecord)
    }

    private func readRecord(_ folder: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("manifest.json")) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    func progress(_ id: String) -> Int { active[id] ?? 0 }

    func remove(_ id: String) throws {
        guard active[id] == nil else { throw ListenerError("This download is in progress") }
        let folder = folder(id)
        if files.fileExists(atPath: folder.path) { try files.removeItem(at: folder) }
    }

    func save(_ session: [String: Any]) async throws -> [String: Any] {
        guard let id = session["libraryItemId"] as? String, !id.isEmpty,
              let tracks = session["tracks"] as? [[String: Any]], !tracks.isEmpty,
              session["chapters"] is [[String: Any]], active[id] == nil else {
            throw ListenerError("Could not start this audiobook download")
        }
        var folder = folder(id)
        if let completed = readRecord(folder) { return completed }
        active[id] = 1
        defer { active.removeValue(forKey: id) }
        try files.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        var bytes: Int64 = 0
        for (index, track) in tracks.enumerated() {
            guard let ino = track["ino"] as? String else { throw ListenerError("Invalid audio track") }
            let path = "/api/player/download/\(pathSegment(id))/\(pathSegment(ino))"
            let target = trackURL(id, index: index, pathExtension: Self.fileExtension(track))
            let checkpoint = target.appendingPathExtension("json")
            let signature = try JSONSerialization.data(withJSONObject: track, options: .sortedKeys)
            if (try? Data(contentsOf: checkpoint)) != signature || !files.fileExists(atPath: target.path) {
                try await client.download(path, listener: listener) { file, response in
                    let attributes = try files.attributesOfItem(atPath: file.path)
                    let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
                    guard response.statusCode == 200, size > 0,
                          response.expectedContentLength < 0 || response.expectedContentLength == size else {
                        throw ListenerError("Could not finish downloading the audio track")
                    }
                    if files.fileExists(atPath: target.path) { try files.removeItem(at: target) }
                    try files.moveItem(at: file, to: target)
                    try signature.write(to: checkpoint, options: .atomic)
                }
            }
            let attributes = try files.attributesOfItem(atPath: target.path)
            bytes += (attributes[.size] as? NSNumber)?.int64Value ?? 0
            active[id] = max(1, (index + 1) * 99 / tracks.count)
        }
        let record: [String: Any] = [
            "session": session, "totalBytes": bytes,
            "downloadedAt": Int64(Date().timeIntervalSince1970 * 1000)
        ]
        try JSONSerialization.data(withJSONObject: record)
            .write(to: folder.appendingPathComponent("manifest.json"), options: .atomic)
        return record
    }

    static func fileExtension(_ track: [String: Any]) -> String {
        switch track["mimeType"] as? String {
        case "audio/mpeg", "audio/mp3": return "mp3"
        case "audio/aac": return "aac"
        case "audio/flac", "audio/x-flac": return "flac"
        case "audio/wav", "audio/x-wav": return "wav"
        default: return "m4b"
        }
    }
}

func pathSegment(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? ""
}
