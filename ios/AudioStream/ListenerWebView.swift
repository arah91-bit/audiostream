import SwiftUI
import WebKit
import UniformTypeIdentifiers

@MainActor
final class ListenerWebView: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKURLSchemeHandler {
    let view: WKWebView
    let player: Player
    private let client: ServerClient
    private let listener: String
    private let downloads: Downloads
    private let offline: OfflineState
    private let origin: URL
    private let controller: WKUserContentController
    private let actions: [String: () -> Void]
    private let validateIdentity: ([String: Any]) -> Bool
    private var closed = false
    private var foreground: Bool
    private var schemeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var bridgeTasks: [Int: Task<Void, Never>] = [:]
    private static let scheme = "audiostream-ui"
    private static let apiRoots: Set<String> = [
        "auth", "version", "home", "browse", "search", "library", "items", "covers", "player",
        "saved", "queue", "preferences", "jobs", "sync", "authors", "series", "genres",
        "narrators", "publishers", "books", "bookmarks", "recording-requests", "reports",
        "health", "book-notes", "book-settings", "ratings", "series-notes", "stats", "backup"
    ]
    private static let policy = "default-src 'self'; script-src 'self'; " +
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; " +
        "img-src 'self' data: blob: https:; connect-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'"

    init(client: ServerClient, identity: [String: Any], foreground: Bool, actions: [String: () -> Void],
         validateIdentity: @escaping ([String: Any]) -> Bool) {
        self.client = client
        self.foreground = foreground
        self.actions = actions
        self.validateIdentity = validateIdentity
        let listener = identity["id"] as? String ?? ""
        self.listener = listener
        let downloads = Downloads(client: client, listener: listener)
        self.downloads = downloads
        let player = Player(client: client, downloads: downloads)
        self.player = player
        let offline = OfflineState(pairing: client.pairing, listener: listener)
        self.offline = offline
        let scope = client.pairing.scope(listener)
        let origin = URL(string: "\(Self.scheme)://\(scope.prefix(40)).audiostream.invalid/")!
        self.origin = origin
        let storeID = UUID(uuidString: "\(scope.prefix(8))-\(scope.dropFirst(8).prefix(4))-\(scope.dropFirst(12).prefix(4))-\(scope.dropFirst(16).prefix(4))-\(scope.dropFirst(20).prefix(12))")!
        let controller = WKUserContentController()
        self.controller = controller
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: storeID)
        config.userContentController = controller
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // Prepare the view after registering the handler on its configuration.
        let proxy = SchemeProxy()
        config.setURLSchemeHandler(proxy, forURLScheme: Self.scheme)
        view = WKWebView(frame: .zero, configuration: config)
        super.init()
        proxy.owner = self
        controller.add(self, name: "listener")
        controller.addUserScript(WKUserScript(source: Self.bootstrap(identity, offline.values, foreground: foreground), injectionTime: .atDocumentStart,
                                            forMainFrameOnly: true))
        view.navigationDelegate = self
        view.isOpaque = false
        view.backgroundColor = UIColor(red: 9 / 255, green: 11 / 255, blue: 16 / 255, alpha: 1)
        view.scrollView.contentInsetAdjustmentBehavior = .never
        player.onChange = { [weak self] state in self?.evaluate("window.updateIOSPlayback", args: [state]) }
        view.load(URLRequest(url: origin))
    }

    func setForeground(_ active: Bool) {
        guard foreground != active else { return }
        foreground = active
        evaluate("window.updateIOSForeground", args: [active])
        if active {
            player.refresh()
        } else {
            player.cancelAcquisitionAutoplay()
            player.checkpointPosition()
        }
    }

    func close() {
        closed = true
        player.close()
        controller.removeScriptMessageHandler(forName: "listener")
        view.stopLoading()
        for task in schemeTasks.values { task.cancel() }
        for task in bridgeTasks.values { task.cancel() }
        schemeTasks.removeAll()
        bridgeTasks.removeAll()
    }

    private func evaluate(_ function: String, args: [Any]) {
        guard !closed,
              let json = try? JSONSerialization.data(withJSONObject: args, options: [.withoutEscapingSlashes]),
              let encoded = String(data: json, encoding: .utf8) else { return }
        view.evaluateJavaScript("\(function)?.apply(null, \(encoded))", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == origin ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        evaluate("window.updateIOSForeground", args: [foreground])
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !closed, message.frameInfo.isMainFrame, message.frameInfo.request.url == origin,
              let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        if let run = actions[action] { run(); return }
        switch action {
        case "open":
            if let session = body["session"] as? [String: Any] {
                let acquisition = body["acquisition"] as? Bool == true
                player.open(session, autoPlay: body["autoPlay"] as? Bool == true,
                            acquisition: acquisition, foreground: foreground)
            }
        case "control":
            if let id = body["item"] as? String, let command = body["command"] as? String {
                player.control(item: id, command: command, value: body["value"] as? Double ?? 0)
            }
        case "writeOfflineValue":
            if let key = body["key"] as? String, let value = body["value"] as? String {
                try? offline.save(key: key, value: value)
            }
        case "request":
            guard let id = body["id"] as? Int, bridgeTasks[id] == nil else { return }
            bridgeTasks[id] = Task {
                defer { bridgeTasks.removeValue(forKey: id) }
                do {
                    let (status, content) = try await bridgeResponse(body)
                    try Task.checkCancellation()
                    evaluate("window.completeAndroidRequest", args: [id, status, content])
                } catch is CancellationError {
                    // The listener view or individual request has been canceled.
                } catch {
                    let data = try? JSONSerialization.data(withJSONObject: ["error": error.localizedDescription])
                    evaluate("window.completeAndroidRequest", args: [id, 503, data.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"])
                }
            }
        case "abort":
            if let id = body["id"] as? Int { bridgeTasks[id]?.cancel() }
        default: break
        }
    }

    private func bridgeResponse(_ request: [String: Any]) async throws -> (Int, String) {
        guard let method = request["method"] as? String, let path = request["path"] as? String,
              let payload = request["body"] as? String else { return (403, "{}") }
        if method == "POST" && path == "/ios/offline/save" {
            guard let body = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: String],
                  let key = body["key"], let value = body["value"] else { return (400, "{}") }
            try offline.save(key: key, value: value)
            return (200, "{}")
        }
        if method == "POST" && path.hasPrefix("/android/download/") {
            let body = try JSONSerialization.jsonObject(with: Data((payload.isEmpty ? "{}" : payload).utf8))
                as? [String: Any] ?? [:]
            let id = body["item"] as? String ?? ""
            let json: Any
            switch path {
            case "/android/download/list": json = downloads.list()
            case "/android/download/remove": try downloads.remove(id); json = [String: String]()
            case "/android/download/progress": json = ["percent": downloads.progress(id)]
            case "/android/download/ebook":
                guard let book = body["id"] as? String, let revision = body["revision"] as? String,
                      let format = body["format"] as? String else { return (400, "{}") }
                json = ["bytes": try await downloads.saveEbook(id, id: book, revision: revision, format: format)]
            case "/android/download/save":
                guard let session = body["session"] as? [String: Any] else { return (400, "{}") }
                json = try await downloads.save(session)
            default: return (403, "{}")
            }
            return (200, String(decoding: try JSONSerialization.data(withJSONObject: json), as: UTF8.self))
        }
        let reader = ReaderEndpoint(method: method, path: path)
        guard ["GET", "PUT", "POST", "DELETE", "PATCH"].contains(method),
              Self.allowed(path) || reader == .json,
              !path.hasPrefix("/api/auth/") || Self.sessionAction(method, path) else {
            return (403, "{}")
        }
        let body: Data? = method == "GET" ? nil : Data((payload.isEmpty ? "{}" : payload).utf8)
        let (data, response) = try await client.data(method, path, body: body, listener: listener)
        try Task.checkCancellation()
        if let reader, !reader.accepts(status: response.statusCode, mime: response.mimeType) {
            return ((400...599).contains(response.statusCode) ? response.statusCode : 502, "{}")
        }
        if path == "/api/auth/me", response.statusCode == 200,
           let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
           let user = result["user"] as? [String: Any], !validateIdentity(user) {
            return (401, "{}")
        }
        if (200..<300).contains(response.statusCode) { player.reconnect() }
        return (response.statusCode, String(decoding: data, as: UTF8.self))
    }

    private static func sessionAction(_ method: String, _ path: String) -> Bool {
        switch method {
        case "GET": return path == "/api/auth/me" || path == "/api/auth/sessions"
        case "POST": return path == "/api/auth/logout?allDevices=1"
        case "DELETE": return path.range(of: "^/api/auth/sessions/[a-zA-Z0-9_-]+$", options: .regularExpression) != nil
        default: return false
        }
    }

    private static func allowed(_ path: String) -> Bool {
        guard let url = URLComponents(string: path), url.path.hasPrefix("/api/") else { return false }
        return apiRoots.contains(String(url.path.dropFirst(5).prefix { $0 != "/" }))
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask)
        schemeTasks[key] = Task { @MainActor in
            defer { schemeTasks.removeValue(forKey: key) }
            do {
                try await serve(urlSchemeTask)
                try Task.checkCancellation()
                urlSchemeTask.didFinish()
            } catch is CancellationError {
                // WKWebView can stop a scheme task as navigation changes.
            } catch {
                guard !Task.isCancelled else { return }
                urlSchemeTask.didFailWithError(error)
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        schemeTasks.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.cancel()
    }

    private func serve(_ task: WKURLSchemeTask) async throws {
        guard !closed, let url = task.request.url, url.scheme == Self.scheme, url.host == origin.host,
              url.user == nil, url.password == nil, url.port == nil,
              task.request.httpMethod == "GET", let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw ListenerError("Invalid listener URL")
        }
        let path = components.percentEncodedPath
        if path == "/offline/ebook",
           let item = components.queryItems?.first(where: { $0.name == "item" })?.value,
           let revision = components.queryItems?.first(where: { $0.name == "revision" })?.value {
            let (data, mime) = try downloads.readerData(item, revision: revision)
            respond(task, url: url, status: 200, headers: ["Content-Type": mime, "Cache-Control": "no-store"])
            task.didReceive(data)
            return
        }
        if path.hasPrefix("/api/") {
            let endpoint = path + (components.percentEncodedQuery.map { "?" + $0 } ?? "")
            if let reader = ReaderEndpoint(method: "GET", path: endpoint), reader != .json {
                let source = task.request.value(forHTTPHeaderField: "Origin")
                guard components.fragment == nil,
                      source == nil || source == "null" || source == String(origin.absoluteString.dropLast()) else {
                    throw ListenerError("Invalid reader origin")
                }
                try await serveReader(task, url: url, endpoint: endpoint, reader: reader)
                return
            }
            let isEvent = path.hasPrefix("/api/jobs/") && path.hasSuffix("/events")
            guard isEvent || path.hasPrefix("/api/covers/") else {
                throw ListenerError("Unknown listener asset")
            }
            if isEvent {
                let (bytes, response) = try await client.bytes(endpoint, listener: listener)
                try Task.checkCancellation()
                respond(task, url: url, status: response.statusCode,
                        headers: ["Content-Type": "text/event-stream"])
                for try await line in bytes.lines {
                    try Task.checkCancellation()
                    task.didReceive(Data((line + "\n").utf8))
                    // An SSE event is delimited by a blank line.
                    if line.hasPrefix("data:") { task.didReceive(Data("\n".utf8)) }
                }
                return
            }
            let (data, response) = try await client.data("GET", endpoint, listener: listener)
            try Task.checkCancellation()
            let mime = response.mimeType ?? "application/octet-stream"
            guard response.statusCode >= 400 || mime.hasPrefix("image/") else {
                throw ListenerError("The server did not return a cover image")
            }
            respond(task, url: url, status: response.statusCode,
                    headers: ["Content-Type": mime, "X-Content-Type-Options": "nosniff"])
            task.didReceive(data)
            return
        }
        let file = path == "/" ? "index.html" : String(path.dropFirst())
        guard !file.contains("%"), !file.contains("\\"),
              !file.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
              let directory = Bundle.main.resourceURL?.appendingPathComponent("listener") else {
            throw ListenerError("Unknown listener asset")
        }
        let asset = directory.appendingPathComponent(file)
        let data = try Data(contentsOf: asset)
        let ext = asset.pathExtension
        let mime = ["js", "mjs"].contains(ext) ? "text/javascript" : UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        respond(task, url: url, status: 200, headers: ["Content-Type": mime, "Content-Security-Policy": Self.policy])
        task.didReceive(data)
    }

    private func serveReader(_ task: WKURLSchemeTask, url: URL, endpoint: String, reader: ReaderEndpoint) async throws {
        var mime = ""
        var expected: Int64 = -1
        var received = 0
        try await client.transfer(endpoint, listener: listener, response: { response in
            try Task.checkCancellation()
            expected = response.expectedContentLength
            guard let type = response.mimeType, reader.accepts(status: response.statusCode, mime: type),
                  expected != 0, expected <= Int64(reader.binaryLimit) else {
                throw ListenerError("Invalid reader asset response")
            }
            mime = type
        }, chunk: { data in
            try Task.checkCancellation()
            guard received + data.count <= reader.binaryLimit else { throw ListenerError("Reader asset too large") }
            // ServerClient emits 256 KiB blocks and a final partial block.
            if received == 0 {
                guard ReaderEndpoint.validPrefix(data, mime: mime) else { throw ListenerError("Invalid reader asset") }
                respond(task, url: url, status: 200, headers: [
                    "Content-Type": mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"
                ])
            }
            received += data.count
            task.didReceive(data)
        })
        guard received > 0, expected < 0 || received == expected else { throw ListenerError("Incomplete reader asset") }
    }

    private func respond(_ task: WKURLSchemeTask, url: URL, status: Int, headers: [String: String]) {
        var fields = headers
        fields["Access-Control-Allow-Origin"] = task.request.value(forHTTPHeaderField: "Origin") ?? "*"
        fields["Access-Control-Allow-Credentials"] = "true"
        if let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields) {
            task.didReceive(response)
        }
    }

    private static func bootstrap(_ identity: [String: Any], _ offline: [String: String], foreground: Bool) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [identity, offline])) ?? Data("[]".utf8)
        let json = String(decoding: data, as: UTF8.self)
        return """
        (() => {
          const send = (action, extra = {}) => window.webkit.messageHandlers.listener.postMessage({action, ...extra});
          const [user, values = {}] = \(json);
          const identity = JSON.stringify(user);
          let playback = "";
          let foreground = \(foreground ? "true" : "false");
          window.updateIOSForeground = (active) => {
            foreground = active;
            window.updateAndroidForeground?.(active);
          };
          window.updateIOSPlayback = (state) => {
            if (!state.autoplayBlocked) playback = JSON.stringify(state);
            else if (playback && JSON.parse(playback).session.sessionId === state.session.sessionId) playback = "";
            window.updateAndroidPlayback?.(state);
          };
          window.AudioStreamIOS = {
            request: (id, method, path, body) => send("request", {id, method, path, body}),
            abort: (id) => send("abort", {id}),
            readOfflineValue: (key) => Object.hasOwn(values, key) ? values[key] : null,
            rememberOfflineValue: (key, value) => { values[key] = value; },
            writeOfflineValue: (key, value) => {
              values[key] = value;
              send("writeOfflineValue", {key, value});
            },
            identity: () => identity,
            foreground: () => foreground,
            playback: () => playback,
            signOut: () => send("signOut"),
            signIn: () => send("signIn"),
            changeServer: () => send("changeServer"),
            openBook: () => {},
            openSession: (session, autoPlay, acquisition) => send("open", {session, autoPlay, acquisition}),
            control: (item, command, value) => {
              if (command === "stop") playback = "";
              send("control", {item, command, value});
            },
          };
        })();
        """
    }
}

@MainActor
private final class SchemeProxy: NSObject, WKURLSchemeHandler {
    weak var owner: ListenerWebView?

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        owner?.webView(webView, start: urlSchemeTask)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        owner?.webView(webView, stop: urlSchemeTask)
    }
}

struct PackagedListener: UIViewRepresentable {
    let listener: ListenerWebView
    func makeUIView(context: Context) -> WKWebView { listener.view }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
