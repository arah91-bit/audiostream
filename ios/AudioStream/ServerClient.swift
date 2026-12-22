import Foundation
import Security


struct ServerResponseError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
}

private struct StoredCookie: Codable {
    let value: String
    let path: String
    let secure: Bool
    let expiry: Date?
}

@MainActor
final class ServerClient {
    let pairing: Pairing
    private let session: URLSession
    private var cookie: StoredCookie?
    private var active = true
    private static let name = "audiostream_session"

    init(pairing: Pairing) {
        self.pairing = pairing
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = 35
        session = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
        cookie = SessionVault.read(StoredCookie.self, key: pairing.scope())
    }

    func invalidate() {
        active = false
        session.invalidateAndCancel()
    }

    func identity(method: String = "GET", credentials: [String: String]? = nil) async throws -> [String: Any] {
        let (data, response) = try await data(
            method, method == "GET" ? "/api/auth/me" : credentials?["code"] == nil ? "/api/auth/login" : "/api/auth/recover",
            body: try credentials.map { try JSONSerialization.data(withJSONObject: $0) }
        )
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard (200..<300).contains(response.statusCode),
              let user = object?["user"] as? [String: Any],
              let id = user["id"] as? String, !id.isEmpty,
              user["username"] is String else {
            throw ServerResponseError(status: response.statusCode,
                                      message: object?["error"] as? String ?? "Could not sign in to AudioStream")
        }
        if method == "POST" {
            guard cookie != nil else {
                throw ServerResponseError(status: 401, message: "The server did not set a usable session. If your listener address uses HTTPS, pair with that address.")
            }
            let verified = try await identity()
            guard verified["id"] as? String == id else {
                throw ServerResponseError(status: 401, message: "Could not verify your AudioStream session")
            }
            return verified
        }
        return user
    }

    func data(_ method: String, _ path: String, body: Data? = nil,
              listener: String? = nil, headers: [String: String] = [:]) async throws -> (Data, HTTPURLResponse) {
        let request = try request(method, path, listener: listener, headers: headers, body: body)
        let (data, response) = try await session.data(for: request)
        return (data, try inspect(response))
    }

    func transfer(_ path: String, listener: String, headers: [String: String] = [:],
                  response: (HTTPURLResponse) throws -> Void, chunk: (Data) throws -> Void) async throws {
        let (bytes, result) = try await bytes(path, listener: listener, headers: headers)
        defer { bytes.task.cancel() }
        try response(result)
        let blockSize = 256 * 1024
        var block = Data(capacity: blockSize)
        for try await byte in bytes {
            block.append(byte)
            if block.count == blockSize {
                try Task.checkCancellation()
                try chunk(block)
                block.removeAll(keepingCapacity: true)
            }
        }
        try Task.checkCancellation()
        if !block.isEmpty { try chunk(block) }
    }

    func bytes(_ path: String, listener: String, headers: [String: String] = [:]) async throws
        -> (URLSession.AsyncBytes, HTTPURLResponse) {
        let request = try request("GET", path, listener: listener, headers: headers)
        let (bytes, response) = try await session.bytes(for: request)
        return (bytes, try inspect(response))
    }

    func signOut() {
        let revocation = try? request("POST", "/api/auth/logout", listener: nil, headers: [:], body: Data("{}".utf8))
        invalidate()
        cookie = nil
        SessionVault.remove(pairing.scope())
        if let revocation {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            let logout = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
            logout.dataTask(with: revocation) { _, _, _ in logout.finishTasksAndInvalidate() }.resume()
        }
    }

    private func request(_ method: String, _ path: String, listener: String?,
                         headers: [String: String], body: Data? = nil) throws -> URLRequest {
        guard active else { throw CancellationError() }
        let url = try pairing.endpoint(path)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        for (header, value) in headers { request.setValue(value, forHTTPHeaderField: header) }
        request.setValue(listener, forHTTPHeaderField: "x-audiostream-listener")
        if let cookie,
           cookie.expiry.map({ $0 > Date() }) ?? true,
           !cookie.secure || url.scheme == "https",
           url.path == cookie.path || url.path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/") {
            request.setValue(Self.name + "=" + cookie.value, forHTTPHeaderField: "Cookie")
        }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func inspect(_ response: URLResponse) throws -> HTTPURLResponse {
        guard active, !Task.isCancelled else { throw CancellationError() }
        guard let response = response as? HTTPURLResponse, let url = response.url,
              !(300..<400).contains(response.statusCode) else {
            throw ListenerError("AudioStream returned an unexpected redirect")
        }
        if let header = response.value(forHTTPHeaderField: "Set-Cookie"),
           !header.lowercased().split(separator: ";").contains(where: {
               $0.trimmingCharacters(in: .whitespaces).hasPrefix("domain=")
           }) {
            let maxAge = header.split(separator: ";").lazy.compactMap { attribute -> Int? in
                let parts = attribute.split(separator: "=", maxSplits: 1)
                guard parts.count == 2, parts[0].trimmingCharacters(in: .whitespaces).lowercased() == "max-age" else {
                    return nil
                }
                return Int(parts[1].trimmingCharacters(in: .whitespaces))
            }.first
            for item in HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url)
                where item.name == Self.name && (!item.isSecure || url.scheme == "https") {
                let expiry = maxAge.map { Date().addingTimeInterval(Double(min($0, 34_560_000))) } ?? item.expiresDate
                if item.value.isEmpty || expiry.map({ $0 <= Date() }) == true {
                    cookie = nil
                    SessionVault.remove(pairing.scope())
                    continue
                }
                let next = StoredCookie(value: item.value, path: item.path, secure: item.isSecure, expiry: expiry)
                try SessionVault.save(next, key: pairing.scope())
                cookie = next
            }
        }
        return response
    }
}

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum SessionVault {
    private static func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "app.audiostream.listener",
         kSecAttrAccount as String: key]
    }

    static func read<T: Decodable>(_ type: T.Type, key: String) -> T? {
        var query = query(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
              let data = value as? Data else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    static func save<T: Encodable>(_ value: T, key: String) throws {
        let data = try JSONEncoder().encode(value)
        let query = query(key)
        let updated = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updated == errSecSuccess { return }
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard updated == errSecItemNotFound, SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
            throw ListenerError("Could not store the AudioStream session")
        }
    }

    static func remove(_ key: String) { SecItemDelete(query(key) as CFDictionary) }
}
