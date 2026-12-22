import AVFoundation
import SwiftUI

@main
struct AudioStreamApp: App {
    @StateObject private var model = ListenerModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            ListenerRoot(model: model)
                .preferredColorScheme(.dark)
                .onOpenURL { model.propose($0.absoluteString) }
                .task { await model.restore() }
                .onChange(of: phase == .active && !model.showPicker && !model.showLogin, initial: true) { _, active in
                    model.listenerForeground = active
                }
        }
    }
}

@MainActor
final class ListenerModel: ObservableObject {
    @Published var candidate: Pairing?
    @Published var selected: Pairing?
    @Published var listener: ListenerWebView?
    @Published var url = ""
    @Published var error: String?
    @Published var busy = false
    @Published var showPicker = false
    @Published var showLogin = false
    @Published var scanner = false
    var listenerForeground = false {
        didSet { listener?.setForeground(listenerForeground) }
    }

    private var client: ServerClient?
    private var signingIn: ServerClient?
    private var restored = false
    private let defaults = UserDefaults.standard
    private let savedServer = "audiostream.paired-server"

    func restore() async {
        guard !restored else { return }
        restored = true
        guard let address = defaults.string(forKey: savedServer), let pairing = try? Pairing(address) else {
            showPicker = candidate == nil
            return
        }
        await connect(pairing, restoring: true)
    }

    func propose(_ text: String) {
        do {
            candidate = try Pairing(text)
            error = nil
            scanner = false
        } catch {
            self.error = error.localizedDescription
            scanner = false
        }
    }

    func connect(_ pairing: Pairing, restoring: Bool = false) async {
        closeCurrent()
        error = nil
        if !restoring { candidate = nil }
        showPicker = false
        showLogin = false
        selected = pairing
        url = pairing.address
        defaults.set(pairing.address, forKey: savedServer)
        let next = ServerClient(pairing: pairing)
        client = next
        busy = true
        defer { if client === next { busy = false } }
        do {
            let identity = try await next.identity()
            guard client === next else { return }
            try activate(identity, client: next)
        } catch {
            guard client === next else { return }
            if let saved = SessionVault.read(Data.self, key: pairing.scope() + ":identity"),
               let identity = (try? JSONSerialization.jsonObject(with: saved)) as? [String: Any] {
                try? activate(identity, client: next, saveIdentity: false)
            }
            if listener == nil && candidate == nil { showLogin = true }
            if (error as? ServerResponseError)?.status != 401 { self.error = error.localizedDescription }
        }
    }

    func signIn(username: String, password: String) async {
        guard let pairing = selected, !busy else { return }
        let next = ServerClient(pairing: pairing)
        signingIn = next
        error = nil
        busy = true
        defer {
            if signingIn === next {
                signingIn = nil
                busy = false
            }
        }
        do {
            let identity = try await next.identity(method: "POST", credentials: ["username": username, "password": password])
            guard signingIn === next else { return }
            // Keep the current listener available until new credentials have been verified.
            try activate(identity, client: next)
            client?.invalidate()
            client = next
            showLogin = false
        } catch {
            guard signingIn === next else { return }
            next.invalidate()
            self.error = error.localizedDescription
        }
    }

    private func activate(_ identity: [String: Any], client: ServerClient, saveIdentity: Bool = true) throws {
        guard let id = identity["id"] as? String, !id.isEmpty else { throw ListenerError("Invalid AudioStream listener") }
        if saveIdentity {
            try SessionVault.save(JSONSerialization.data(withJSONObject: identity), key: client.pairing.scope() + ":identity")
        }
        listener?.close()
        listener = ListenerWebView(client: client, identity: identity, foreground: listenerForeground, actions: [
            "changeServer": { [weak self] in self?.changeServer() },
            "signIn": { [weak self] in self?.showLogin = true; self?.error = nil },
            "signOut": { [weak self] in self?.signOut() }
        ], validateIdentity: { [weak self, weak client] received in
            guard let self, let client, self.client === client else { return false }
            if received["id"] as? String == id { return true }
            Task { @MainActor in
                guard self.client === client else { return }
                try? self.activate(received, client: client)
            }
            return false
        })
    }

    func changeServer() {
        error = nil
        candidate = nil
        showPicker = true
    }

    func signOut() {
        cancelSignIn()
        listener?.close()
        listener = nil
        if let client {
            client.signOut()
            SessionVault.remove(client.pairing.scope() + ":identity")
        }
        client = selected.map(ServerClient.init)
        error = nil
        showLogin = true
    }

    private func cancelSignIn() {
        if let signingIn {
            signingIn.invalidate()
            self.signingIn = nil
            busy = false
        }
    }

    private func closeCurrent() {
        cancelSignIn()
        listener?.close()
        listener = nil
        client?.invalidate()
    }
}

private struct ListenerRoot: View {
    @ObservedObject var model: ListenerModel
    private enum Field: Hashable { case server, username, password, code }
    @FocusState private var focused: Field?
    @State private var username = ""
    @State private var password = ""

    var body: some View {
        Group {
            if let listener = model.listener {
                PackagedListener(listener: listener).id(ObjectIdentifier(listener))
            } else {
                ZStack {
                    Color(red: 9 / 255, green: 11 / 255, blue: 16 / 255).ignoresSafeArea()
                    VStack(spacing: 18) {
                        Text("AudioStream").font(.largeTitle.bold())
                        if model.busy { ProgressView() }
                        else if model.selected == nil { Button("Pair server", action: model.changeServer) }
                        else { Button("Sign in") { model.showLogin = true } }
                    }
                    .tint(.orange)
                }
            }
        }
        .sheet(isPresented: $model.showPicker, onDismiss: { model.error = nil }) {
            NavigationStack {
                Form {
                    Section("Server URL") {
                        TextField("https://audiostream.example.com", text: $model.url)
                            .keyboardType(.URL).textContentType(.URL).textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityLabel("Server URL")
                            .focused($focused, equals: .server)
                            .submitLabel(.go)
                            .onSubmit { focused = nil; model.propose(model.url) }
                        Button("Continue") { focused = nil; model.propose(model.url) }
                        Button("Scan pairing QR") { focused = nil; model.scanner = true }
                        Text("You can always pair manually by entering the server address above.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.circle")
                            .foregroundStyle(.red).accessibilityLabel("Error. " + error)
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .navigationTitle("Pair AudioStream")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.showPicker = false } } }
                .sheet(isPresented: $model.scanner) {
                    QRScanner(onScan: { model.propose($0) }, onError: { model.error = $0; model.scanner = false })
                        .overlay(alignment: .topTrailing) {
                            Button("Cancel") { model.scanner = false }.buttonStyle(.borderedProminent).padding()
                        }
                }
                .modifier(PairingConfirmation(model: model))
            }
        }
        .sheet(isPresented: $model.showLogin, onDismiss: { password = "" }) {
            NavigationStack {
                Form {
                    if let server = model.selected {
                        Section("Server") {
                            Text(server.address).textSelection(.enabled)
                            Button("Change server") {
                                model.showLogin = false
                                Task { @MainActor in model.changeServer() }
                            }
                        }
                    }
                    Section("Audiobookshelf account") {
                        Text("Username").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                        TextField("Username", text: $username)
                            .focused($focused, equals: .username)
                            .submitLabel(.next)
                            .onSubmit { focused = .password }
                            .textContentType(.username).autocorrectionDisabled().textInputAutocapitalization(.never)
                        Text("Password").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                        SecureField("Password", text: $password).textContentType(.password)
                            .focused($focused, equals: .password)
                            .submitLabel(.done).onSubmit { focused = nil }
                        Button(model.busy ? "Signing in…" : "Sign in") {
                            focused = nil
                            let secret = password
                            password = ""
                            Task { await model.signIn(username: username, password: secret) }
                        }
                        .disabled(model.busy || username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || password.isEmpty)
                    }
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.circle")
                            .foregroundStyle(.red).accessibilityLabel("Error. " + error)
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .navigationTitle("Sign in to AudioStream")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.showLogin = false } } }
            }
        }
        .modifier(PairingConfirmation(model: model, enabled: !model.showPicker && !model.showLogin))
        .onChange(of: model.candidate) { _, value in
            if value != nil && model.showLogin { model.showLogin = false }
        }
    }
}

private struct PairingConfirmation: ViewModifier {
    @ObservedObject var model: ListenerModel
    var enabled = true

    func body(content: Content) -> some View {
        content.alert("Pair with this server?", isPresented: Binding(
            get: { enabled && model.candidate != nil },
            set: { if !$0 && enabled { model.candidate = nil } }
        ), presenting: model.candidate) { server in
            Button(server.insecure ? "Pair using HTTP" : "Pair server") { Task { await model.connect(server) } }
            Button("Cancel", role: .cancel) { model.candidate = nil }
        } message: { server in
            Text(server.address + (server.insecure ? "\n\nHTTP sends your sign-in and media without encryption. Pair only if you trust this network." : ""))
        }
    }
}

private struct QRScanner: UIViewControllerRepresentable {
    let onScan: (String) -> Void
    let onError: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerController { ScannerController(onScan: onScan, onError: onError) }
    func updateUIViewController(_ uiViewController: ScannerController, context: Context) {}
}

private final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let onScan: (String) -> Void
    private let onError: (String) -> Void
    private let capture = AVCaptureSession()
    private let captureQueue = DispatchQueue(label: "app.audiostream.listener.camera")
    private var preview: AVCaptureVideoPreviewLayer?
    private var delivered = false

    init(onScan: @escaping (String) -> Void, onError: @escaping (String) -> Void) {
        self.onScan = onScan
        self.onError = onError
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        Task { @MainActor in
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                onError("Enter your server URL to pair manually, or enable camera access in Settings.")
                return
            }
            do {
                guard let camera = AVCaptureDevice.default(for: .video) else { throw ListenerError("The camera is unavailable.") }
                let input = try AVCaptureDeviceInput(device: camera)
                let metadata = AVCaptureMetadataOutput()
                guard capture.canAddInput(input), capture.canAddOutput(metadata) else {
                    throw ListenerError("The camera cannot scan pairing QR codes.")
                }
                capture.addInput(input)
                capture.addOutput(metadata)
                metadata.setMetadataObjectsDelegate(self, queue: .main)
                metadata.metadataObjectTypes = [.qr]
                let layer = AVCaptureVideoPreviewLayer(session: capture)
                layer.videoGravity = .resizeAspectFill
                layer.frame = view.bounds
                view.layer.addSublayer(layer)
                preview = layer
                let session = capture
                captureQueue.async { session.startRunning() }
            } catch { onError(error.localizedDescription) }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        let session = capture
        captureQueue.async { session.stopRunning() }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard !delivered, let result = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue else { return }
        delivered = true
        onScan(result)
    }
}
