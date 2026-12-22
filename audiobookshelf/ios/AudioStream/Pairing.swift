import Foundation
import CryptoKit

struct Pairing: Equatable {
    let base: URL
    var address: String { base.absoluteString }
    var insecure: Bool { base.scheme == "http" }

    init(_ value: String) throws {
        guard var parts = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            throw ListenerError("Enter a complete AudioStream server URL")
        }
        if parts.scheme == "audiostream" {
            guard parts.host == "pair", parts.path.isEmpty, parts.port == nil,
                  parts.user == nil, parts.password == nil, parts.fragment == nil,
                  let query = parts.queryItems, query.count == 1, query[0].name == "url",
                  let url = query[0].value, let decoded = URLComponents(string: url) else {
                throw ListenerError("Invalid AudioStream pairing link")
            }
            parts = decoded
        }
        guard let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.string?.split(separator: "/").dropFirst().first?.hasSuffix(":") != true,
              parts.port.map({ (1...65535).contains($0) }) ?? true,
              Self.safePath(parts.percentEncodedPath) else {
            throw ListenerError("Enter a complete HTTPS or HTTP AudioStream server URL")
        }
        parts.scheme = scheme
        parts.host = host
        if parts.port == (scheme == "https" ? 443 : 80) { parts.port = nil }
        var path = parts.percentEncodedPath
        while path.hasSuffix("/") { path.removeLast() }
        parts.percentEncodedPath = path
        guard let url = parts.url else { throw ListenerError("Invalid AudioStream server URL") }
        base = url
    }

    func endpoint(_ path: String) throws -> URL {
        guard let suffix = URLComponents(string: path), suffix.fragment == nil,
              suffix.scheme == nil, suffix.host == nil, path.hasPrefix("/api/"),
              Self.safePath(suffix.percentEncodedPath),
              let target = URL(string: address + path) else {
            throw ListenerError("Invalid AudioStream API path")
        }
        return target
    }

    private static func safePath(_ encodedPath: String) -> Bool {
        let path = encodedPath.lowercased()
        return !["%2f", "%5c", "%25", "\\"].contains(where: { path.contains($0) }) &&
            !path.replacingOccurrences(of: "%2e", with: ".").split(separator: "/")
                .contains(where: { $0 == "." || $0 == ".." })
    }

    func scope(_ listener: String = "") -> String { Self.digest(address + "\n" + listener) }

    static func digest(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct ListenerError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

// Only the reader's JSON calls go through the message bridge. Keep the binary
// routes separate so a file can never be interpreted as a script or JSON.
enum ReaderEndpoint {
    case json, image, pdf

    init?(method: String, path: String) {
        guard path.hasPrefix("/api/"), let url = URLComponents(string: path),
              url.fragment == nil, url.host == nil, url.scheme == nil else { return nil }
        let fields = url.queryItems ?? []
        func has(_ names: String...) -> Bool {
            guard names.count == fields.count else { return false }
            return names.allSatisfy { name in
                guard let value = fields.first(where: { $0.name == name })?.value,
                      !value.isEmpty else { return false }
                if name == "chapter" || name == "index" {
                    return value.utf8.count <= 5 && value.utf8.allSatisfy { (48...57).contains($0) }
                }
                return true
            }
        }
        switch (method, url.percentEncodedPath) {
        case ("GET", "/api/ebooks"), ("POST", "/api/ebooks"),
             ("POST", "/api/passages/checkpoint"), ("POST", "/api/passages/resolve"):
            guard url.query == nil else { return nil }
            self = .json
        case ("GET", "/api/ebooks/attached"):
            guard has("itemId") else { return nil }
            self = .json
        case ("GET", "/api/ebooks/chapters"), ("POST", "/api/ebooks/retry"):
            guard has("id") else { return nil }
            self = .json
        case ("GET", "/api/ebooks/image"):
            guard has("id", "chapter", "index") else { return nil }
            self = .image
        case ("GET", "/api/ebooks/file"):
            guard has("id") else { return nil }
            self = .pdf
        default: return nil
        }
    }

    func accepts(status: Int, mime: String?) -> Bool {
        switch self {
        case .json:
            return (status == 200 || status == 202 || (400...599).contains(status)) && mime == "application/json"
        case .image:
            return status == 200 && ["image/jpeg", "image/png", "image/gif", "image/webp"].contains(mime ?? "")
        case .pdf:
            return status == 200 && mime == "application/pdf"
        }
    }

    var binaryLimit: Int {
        switch self {
        case .image: return 5 * 1024 * 1024
        case .pdf: return 64 * 1024 * 1024
        case .json: return 0
        }
    }

    static func validPrefix(_ data: Data, mime: String) -> Bool {
        switch mime {
        case "application/pdf": return data.starts(with: "%PDF-".utf8)
        case "image/jpeg": return data.starts(with: [0xff, 0xd8])
        case "image/png": return data.starts(with: [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])
        case "image/gif": return data.starts(with: "GIF87a".utf8) || data.starts(with: "GIF89a".utf8)
        case "image/webp": return data.starts(with: "RIFF".utf8) && data.dropFirst(8).starts(with: "WEBP".utf8)
        default: return false
        }
    }
}

struct AudioRange {
    let first: Int64
    let last: Int64
    let total: Int64

    init?(_ value: String) {
        guard value.range(of: "^bytes [0-9]+-[0-9]+/[0-9]+$", options: .regularExpression) != nil else { return nil }
        let parts = value.split(whereSeparator: { " -/".contains($0) })
        guard parts.count == 4, parts[0] == "bytes",
              let first = Int64(parts[1]), let last = Int64(parts[2]), let total = Int64(parts[3]),
              first >= 0, first <= last, last < total else { return nil }
        self.first = first
        self.last = last
        self.total = total
    }
}
