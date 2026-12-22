import Foundation

@MainActor
final class Downloads {
    private struct PartialTrack: Codable {
        let signature: Data
        let validator: String?
        let total: Int64
        let offset: Int64
        var completed = false
    }

    private struct RestartFromZero: Error {}

    private static let maximumCoverBytes = 8 * 1024 * 1024
    private static let chunkBytes: Int64 = 4 * 1024 * 1024
    let client: ServerClient
    let listener: String
    private let directory: URL
    private let files = FileManager.default
    private var active: [String: Int] = [:]
    var onCompleted: ((String) -> Void)?

    init(client: ServerClient, listener: String) {
        self.client = client
        self.listener = listener
        directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AudioStream", isDirectory: true)
            .appendingPathComponent(client.pairing.scope(listener), isDirectory: true)
    }

    private func folder(_ id: String) -> URL { directory.appendingPathComponent(Pairing.digest(id), isDirectory: true) }

    func matchingTracks(_ session: [String: Any]) -> [[String: Any]]? {
        guard let id = session["libraryItemId"] as? String, let saved = manifest(id),
              let duration = session["duration"] as? Double, saved["duration"] as? Double == duration,
              saved["audioRevision"] as? String == session["audioRevision"] as? String,
              let local = saved["tracks"] as? [[String: Any]], !local.isEmpty else { return nil }
        // An HLS playlist covers the whole book and uses the transcode session ID as its inode.
        if session["playbackMethod"] as? String == "hls" { return local }
        guard let tracks = session["tracks"] as? [[String: Any]], tracks.count == local.count else { return nil }
        for index in local.indices {
            let file = local[index], track = tracks[index]
            guard let ino = file["ino"] as? String, !ino.isEmpty, ino == track["ino"] as? String,
                  file["duration"] as? Double == track["duration"] as? Double,
                  file["startOffset"] as? Double == track["startOffset"] as? Double else { return nil }
            if let expected = (track["sizeBytes"] as? NSNumber)?.int64Value {
                let size = file["sizeBytes"] as? Int64 ??
                    (try? fileSize(trackURL(id, index: index, pathExtension: Self.fileExtension(file))))
                guard size == expected else { return nil }
            }
        }
        return local
    }

    func localTrack(_ session: [String: Any], index: Int) -> URL? {
        guard let id = session["libraryItemId"] as? String, let local = matchingTracks(session),
              local.indices.contains(index) else { return nil }
        let file = trackURL(id, index: index, pathExtension: Self.fileExtension(local[index]))
        return files.fileExists(atPath: file.path) ? file : nil
    }

    func artwork(_ id: String, path: String, connected: Bool) async -> Data? {
        guard path.hasPrefix("/api/covers/") else { return nil }
        if connected, let remote = try? await fetchArtwork(path) { return remote }
        return try? Data(contentsOf: coverFile(id, path: path))
    }

    private func coverFile(_ id: String, path: String) -> URL {
        folder(id).appendingPathComponent("cover-" + Pairing.digest(path))
    }

    private func fetchArtwork(_ path: String) async throws -> Data? {
        var data = Data()
        try await client.transfer(path, listener: listener, response: { response in
            guard response.statusCode == 200, response.mimeType?.hasPrefix("image/") == true,
                  response.expectedContentLength <= Int64(Self.maximumCoverBytes) else {
                throw ListenerError("Invalid cover image response")
            }
        }, chunk: { chunk in
            guard data.count + chunk.count <= Self.maximumCoverBytes else {
                throw ListenerError("The cover image is too large")
            }
            data.append(chunk)
        })
        return data.isEmpty ? nil : data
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
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("manifest.json")),
              let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let saved = record["session"] as? [String: Any],
              let id = saved["libraryItemId"] as? String, Pairing.digest(id) == folder.lastPathComponent,
              let tracks = saved["tracks"] as? [[String: Any]], !tracks.isEmpty,
              var remaining = record["totalBytes"] as? Int64 else { return nil }
        // Older manifests only contain a total. Validate that too, before
        // advertising a download or replacing an already playing stream.
        for (index, track) in tracks.enumerated() {
            let file = trackURL(id, index: index, pathExtension: Self.fileExtension(track))
            guard let size = try? fileSize(file), size > 0, size <= remaining,
                  (track["sizeBytes"] as? Int64 ?? size) == size else { return nil }
            remaining -= size
        }
        return remaining == 0 ? record : nil
    }

    func saveEbook(_ item: String, id: String, revision: String, format: String) async throws -> Int {
        guard manifest(item) != nil, ["epub", "pdf"].contains(format) else {
            throw ListenerError("Invalid book download")
        }
        let query = "?id=" + pathSegment(id) + "&revision=" + pathSegment(revision)
        let file = folder(item).appendingPathComponent("ebook-" + Pairing.digest(revision))
        let (data, response) = try await client.data("GET", "/api/ebooks/file" + query, listener: listener)
        guard response.statusCode == 200, !data.isEmpty,
              response.mimeType == (format == "pdf" ? "application/pdf" : "application/epub+zip") else {
            throw ListenerError("Could not download ebook")
        }
        if format == "pdf" {
            try data.write(to: file.appendingPathExtension("pdf"), options: .atomic)
            return data.count
        }
        let (text, result) = try await client.data("GET", "/api/ebooks/chapters" + query, listener: listener)
        guard result.statusCode == 200,
              let payload = try JSONSerialization.jsonObject(with: text) as? [String: Any],
              let chapters = payload["chapters"] as? [Any], !chapters.isEmpty else {
            throw ListenerError("Could not download chapters")
        }
        try data.write(to: file.appendingPathExtension("epub"), options: .atomic)
        try text.write(to: file.appendingPathExtension("json"), options: .atomic)
        return data.count + text.count
    }

    func readerData(_ item: String, revision: String) throws -> (Data, String) {
        let file = folder(item).appendingPathComponent("ebook-" + Pairing.digest(revision))
        let chapters = file.appendingPathExtension("json")
        if files.fileExists(atPath: chapters.path) {
            return (try Data(contentsOf: chapters), "application/json")
        }
        return (try Data(contentsOf: file.appendingPathExtension("pdf")), "application/pdf")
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
        if let completed = readRecord(folder) {
            guard matchingTracks(session) != nil else { throw ListenerError("A different recording is downloaded") }
            return completed
        }
        let repairing = files.fileExists(atPath: folder.appendingPathComponent("manifest.json").path)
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
            let expected = (track["sizeBytes"] as? NSNumber)?.int64Value
            let stored = (try? fileSize(target)) ?? 0
            if repairing || (try? Data(contentsOf: checkpoint)) != signature ||
                stored <= 0 || stored != (expected ?? stored) {
                try await downloadTrack(path, to: target, signature: signature) { offset, total in
                    let completed = Double(index) + Double(offset) / Double(total)
                    active[id] = min(99, max(1, Int(completed * 100 / Double(tracks.count))))
                }
                if let expected, try fileSize(target) != expected { throw invalidSize() }
                try signature.write(to: checkpoint, options: .atomic)
            }
            bytes += try fileSize(target)
            active[id] = min(99, max(1, (index + 1) * 100 / tracks.count))
        }
        if let path = session["coverUrl"] as? String, path.hasPrefix("/api/covers/"),
           let artwork = try? await fetchArtwork(path) {
            try? artwork.write(to: coverFile(id, path: path), options: .atomic)
        }
        try Task.checkCancellation()
        var savedSession = session
        savedSession.removeValue(forKey: "passageTime")
        let record: [String: Any] = [
            "session": savedSession, "totalBytes": bytes,
            "downloadedAt": Int64(Date().timeIntervalSince1970 * 1000)
        ]
        try JSONSerialization.data(withJSONObject: record)
            .write(to: folder.appendingPathComponent("manifest.json"), options: .atomic)
        onCompleted?(id)
        return record
    }

    private func downloadTrack(_ path: String, to target: URL, signature: Data,
                               report: (Int64, Int64) -> Void) async throws {
        let part = target.appendingPathExtension("part")
        let receipt = part.appendingPathExtension("json")
        var partial = try loadPartial(part, receipt: receipt, signature: signature)
        if let partial, partial.total > 0 { report(partial.offset, partial.total) }

        do {
            while partial?.completed != true {
                if let partial, partial.validator == nil { throw RestartFromZero() }
                let offset = partial?.offset ?? 0
                let requestedEnd = offset + min(Self.chunkBytes - 1, Int64.max - offset)
                var headers = ["Range": "bytes=\(offset)-\(requestedEnd)"]
                if let validator = partial?.validator { headers["If-Range"] = validator }
                var expected: Int64 = 0
                var total: Int64 = 0
                var etag: String?
                var buffer = Data()
                try await client.transfer(path, listener: listener, headers: headers, response: { response in
                    if response.statusCode == 200 || (response.statusCode == 416 && offset > 0) {
                        throw RestartFromZero()
                    }
                    guard response.statusCode == 206 else {
                        throw ListenerError("Could not download the audio track (\(response.statusCode))")
                    }
                    try checkEncoding(response)
                    guard let header = response.value(forHTTPHeaderField: "Content-Range"),
                          let range = AudioRange(header),
                          range.first == offset, range.total > offset,
                          range.last == min(requestedEnd, range.total - 1) else {
                        throw ListenerError("AudioStream returned an invalid download range")
                    }
                    let received = response.value(forHTTPHeaderField: "ETag")
                    if let partial, partial.validator != received || partial.total != range.total {
                        throw RestartFromZero()
                    }
                    etag = received.flatMap { Self.isStrongETag($0) ? $0 : nil }
                    total = range.total
                    expected = range.last - offset + 1
                }, chunk: { chunk in
                    guard Int64(buffer.count + chunk.count) <= expected else { throw invalidSize() }
                    buffer.append(chunk)
                })
                guard expected > 0, buffer.count == expected else { throw invalidSize() }
                let next = PartialTrack(signature: signature, validator: etag, total: total,
                                        offset: offset + expected, completed: offset + expected == total)
                try write(buffer, at: offset, to: part, receipt: receipt, state: next)
                partial = next
                report(next.offset, next.total)
            }
        } catch is RestartFromZero {
            try await replayTrack(path, part: part, receipt: receipt, signature: signature, partial: partial,
                                  report: report)
        }
        try replaceTrack(with: part, at: target)
        try files.removeItem(at: receipt)
    }

    private func replayTrack(_ path: String, part: URL, receipt: URL, signature: Data,
                             partial: PartialTrack?, report: (Int64, Int64) -> Void) async throws {
        var total: Int64 = 0
        var offset: Int64 = 0
        var buffer = Data()
        if let partial, partial.validator != nil {
            // Unvalidated replays can rewrite the part with a different representation.
            let replay = PartialTrack(signature: signature, validator: nil, total: 0, offset: partial.offset)
            try JSONEncoder().encode(replay).write(to: receipt, options: .atomic)
        }
        func checkpoint() throws {
            let next = PartialTrack(signature: signature, validator: nil, total: total,
                                    offset: offset + Int64(buffer.count))
            try write(buffer, at: offset, to: part, receipt: receipt, state: next, compare: true)
            offset = next.offset
            buffer.removeAll(keepingCapacity: true)
            if total > 0 { report(offset, total) }
            else { report(offset, offset + Self.chunkBytes) }
        }
        try await client.transfer(path, listener: listener, response: { response in
            try checkEncoding(response)
            guard response.statusCode == 200, response.value(forHTTPHeaderField: "Content-Range") == nil else {
                throw ListenerError("Could not finish downloading the audio track (\(response.statusCode))")
            }
            total = max(0, response.expectedContentLength)
        }, chunk: { chunk in
            let size = offset + Int64(buffer.count) + Int64(chunk.count)
            guard total == 0 || size <= total else { throw invalidSize() }
            buffer.append(chunk)
            if buffer.count >= Self.chunkBytes { try checkpoint() }
        })
        let size = offset + Int64(buffer.count)
        guard size > 0, total == 0 || size == total else { throw invalidSize() }
        if !buffer.isEmpty { try checkpoint() }
        // A shorter representation may leave a suffix from the previous attempt.
        let output = try FileHandle(forWritingTo: part)
        defer { try? output.close() }
        try output.truncate(atOffset: UInt64(size))
        try output.synchronize()
        let completed = PartialTrack(signature: signature, validator: nil, total: size, offset: size, completed: true)
        try JSONEncoder().encode(completed).write(to: receipt, options: .atomic)
        report(size, size)
    }

    private func write(_ data: Data, at offset: Int64, to part: URL, receipt: URL,
                       state: PartialTrack, compare: Bool = false) throws {
        if offset == 0, !files.fileExists(atPath: part.path) { try Data().write(to: part, options: .atomic) }
        let output = try FileHandle(forUpdating: part)
        defer { try? output.close() }
        try output.seek(toOffset: UInt64(offset))
        let previous = compare ? try output.read(upToCount: data.count) : nil
        if previous != data {
            try output.seek(toOffset: UInt64(offset))
            try output.write(contentsOf: data)
        }
        try output.synchronize()
        try JSONEncoder().encode(state).write(to: receipt, options: .atomic)
    }

    private func invalidSize() -> ListenerError {
        ListenerError("The download size did not match the expected audio size")
    }

    private func loadPartial(_ part: URL, receipt: URL, signature: Data) throws -> PartialTrack? {
        guard let data = try? Data(contentsOf: receipt),
              let saved = try? JSONDecoder().decode(PartialTrack.self, from: data),
              saved.signature == signature, saved.validator.map(Self.isStrongETag) ?? true,
              saved.offset > 0, saved.total == 0 || saved.offset <= saved.total,
              let size = try? fileSize(part), size >= saved.offset else {
            try discardPartial(part, receipt: receipt)
            return nil
        }
        if size > saved.offset {
            // A crash between writing bytes and committing the receipt leaves an unverified suffix.
            let output = try FileHandle(forWritingTo: part)
            defer { try? output.close() }
            try output.truncate(atOffset: UInt64(saved.offset))
        }
        return saved
    }

    private func discardPartial(_ part: URL, receipt: URL) throws {
        for file in [receipt, part] where files.fileExists(atPath: file.path) {
            try files.removeItem(at: file)
        }
    }

    private func checkEncoding(_ response: HTTPURLResponse) throws {
        if let encoding = response.value(forHTTPHeaderField: "Content-Encoding"), encoding.lowercased() != "identity" {
            throw ListenerError("AudioStream returned an encoded download response")
        }
    }

    private func fileSize(_ url: URL) throws -> Int64 {
        let attributes = try files.attributesOfItem(atPath: url.path)
        return (attributes[.size] as? NSNumber)?.int64Value ?? 0
    }

    private func replaceTrack(with file: URL, at target: URL) throws {
        try Task.checkCancellation()
        if files.fileExists(atPath: target.path) { try files.removeItem(at: target) }
        try files.moveItem(at: file, to: target)
    }

    private static func isStrongETag(_ etag: String) -> Bool {
        etag.range(of: #"^"[^" ]*"$"#, options: .regularExpression) != nil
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
