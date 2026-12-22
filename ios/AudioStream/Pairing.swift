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

// The reader asks for chapter JSON through the message bridge and PDF bytes
// through the WebView scheme handler. Keep the two response types separate.
enum ReaderEndpoint {
    case chapters, pdf

    init?(method: String, path: String) {
        guard method == "GET", path.hasPrefix("/api/"), let url = URLComponents(string: path),
              url.fragment == nil, let fields = url.queryItems, fields.count == 1,
              fields[0].name == "id", let id = fields[0].value, !id.isEmpty else { return nil }
        switch url.percentEncodedPath {
        case "/api/ebooks/chapters": self = .chapters
        case "/api/ebooks/file": self = .pdf
        default: return nil
        }
    }

    func accepts(status: Int, mime: String?) -> Bool {
        switch self {
        case .chapters: return (status == 200 || (400...599).contains(status)) && mime == "application/json"
        case .pdf: return status == 200 && mime == "application/pdf"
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
