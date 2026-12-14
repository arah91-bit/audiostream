import XCTest

final class ListenerAcceptanceTests: XCTestCase {
    private let address = "http://127.0.0.1:18997"

    @MainActor
    private func openListener() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        // Open the acquisition fixture even if another XCTest paired a different server.
        var link = URLComponents()
        link.scheme = "audiostream"
        link.host = "pair"
        link.queryItems = [URLQueryItem(name: "url", value: address)]
        app.open(link.url!)
        tap(app.alerts.buttons["Pair using HTTP"])

        let username = app.textFields["Username"]
        if !username.waitForExistence(timeout: 15) {
            XCTAssertTrue(app.webViews.buttons["Browse"].firstMatch.waitForExistence(timeout: 120))
            return app
        }
        username.tap()
        username.typeText("alice")
        let password = app.secureTextFields["Password"]
        password.tap()
        password.typeText("fixture")
        // The sign-in form is a collection view and the underlying screen shares the button label.
        tap(app.collectionViews.buttons["Sign in"])

        return app
    }

    @MainActor
    func testReadAndListenFromSaved() async throws {
        let app = openListener()
        let web = app.webViews.firstMatch
        tap(web.buttons["Settings"], timeout: 120)
        tap(web.buttons["Saved"])
        tap(web.buttons["Read"].firstMatch, timeout: 30)
        XCTAssertTrue(web.buttons["Bookmarks"].firstMatch.waitForExistence(timeout: 20), web.debugDescription)
        tap(web.buttons["Listen"].firstMatch)
        XCTAssertTrue(web.buttons["Pause"].firstMatch.waitForExistence(timeout: 30), web.debugDescription)
        // Audio starts at 30 seconds by default. The ebook maps to 55.
        let progress: Progress = try await eventually("native playback honors the reader position") {
            guard let point = try await self.state().progress["4"], point.currentTime >= 55 else { return nil }
            return point
        }
        XCTAssertLessThan(progress.currentTime, 85)
        tap(web.buttons["Read ebook"].firstMatch)
        XCTAssertTrue(web.buttons["Bookmarks"].firstMatch.waitForExistence(timeout: 20))
    }

    @MainActor
    func testBackgroundImportOffersReadyNoticeOnce() async throws {
        let app = openListener()
        try await startImport("1", in: app, chooseSecondEdition: true)
        closeBook(in: app)
        tap(app.webViews.buttons["Settings"])
        tap(app.webViews.buttons["Saved"])
        let savedImport = app.webViews.buttons.matching(NSPredicate(
            format: "label CONTAINS %@ AND label CONTAINS %@", "Fixture 1", "Downloading 15%"
        )).firstMatch
        XCTAssertTrue(savedImport.waitForExistence(timeout: 10))
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackgroundSuspended, timeout: 12) || app.state == .runningBackground)
        _ = try await request("/fixture/ready/1", method: "POST")
        app.activate()

        let firstNotice = app.webViews.buttons["Fixture 1 is ready. Play"]
        XCTAssertTrue(firstNotice.waitForExistence(timeout: 20))
        let noticeState = try await state()
        XCTAssertNil(noticeState.plays["1"])
        XCTAssertEqual(noticeState.claims["1"], [Claim(claimed: true, started: false)])
        tap(app.webViews.buttons["Dismiss"])
        app.terminate()
        app.launch()
        XCTAssertTrue(app.webViews.buttons["Browse"].firstMatch.waitForExistence(timeout: 120))
        _ = try await eventually("iPhone retries the claim after restarting") {
            try await self.state().claims["1"]?.count == 2 ? true : nil
        }
        XCTAssertFalse(firstNotice.exists)
    }

    @MainActor
    func testSecondClientClaimsBackgroundImport() async throws {
        let app = openListener()
        try await startImport("2", in: app)
        closeBook(in: app)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackgroundSuspended, timeout: 12) || app.state == .runningBackground)
        _ = try await request("/fixture/ready/2", method: "POST")
        let secondClient = try await request("/api/saved/2/imports/2/ready-notice", method: "POST", body: ["started": false])
        XCTAssertEqual(secondClient["claimed"] as? Bool, true)
        app.activate()
        _ = try await eventually("iPhone observes the second client's acknowledgement") {
            try await self.state().claims["2"]?.count == 2 ? true : nil
        }
        XCTAssertFalse(app.webViews.buttons["Fixture 2 is ready. Play"].exists)
    }

    @MainActor
    func testForegroundImportStartsNativePlaybackAndSyncsRewind() async throws {
        let app = openListener()
        try await startImport("3", in: app)
        _ = try await request("/fixture/ready/3", method: "POST")
        let pause = app.webViews.buttons["Pause"].firstMatch
        XCTAssertTrue(pause.waitForExistence(timeout: 30))
        let started = try await eventually("playback acknowledges the ready import") {
            try await self.state().claims["3"]?.last?.started == true ? true : nil
        }
        XCTAssertTrue(started)
        let beforeRewind: Progress = try await eventually("native playback has advanced from 30 seconds") {
            let progress = try await self.state().progress["3"]
            guard let progress, progress.currentTime > 30 else { return nil }
            return progress
        }
        tap(pause)
        tap(app.webViews.buttons["Back 15 seconds"].firstMatch)
        let rewound: Progress = try await eventually("native rewind makes a newer, lower checkpoint") {
            let progress = try await self.state().progress["3"]
            guard let progress, progress.changedAt > beforeRewind.changedAt,
                  progress.currentTime < beforeRewind.currentTime - 5 else { return nil }
            return progress
        }

        // Replay the old checkpoint from a second client and open a new playback session.
        _ = try await request("/api/player/session/session-3/sync", method: "POST", body: [
            "libraryItemId": "3", "currentTime": beforeRewind.currentTime, "changedAt": beforeRewind.changedAt,
        ])
        let resumed = try await request("/api/player/3/play", method: "POST")
        let resumeTime = try XCTUnwrap((resumed["session"] as? [String: Any])?["currentTime"] as? Double)
        XCTAssertGreaterThanOrEqual(resumeTime, rewound.currentTime)
        XCTAssertLessThan(resumeTime, beforeRewind.currentTime - 5)
    }

    @MainActor
    private func closeBook(in app: XCUIApplication) {
        let close = app.webViews.buttons["Close"].firstMatch
        tap(close)
        // WebKit can scroll the sheet on the first synthesized tap.
        if !close.waitForNonExistence(timeout: 3) { tap(close) }
        XCTAssertTrue(close.waitForNonExistence(timeout: 10))
    }

    @MainActor
    private func startImport(_ item: String, in app: XCUIApplication, chooseSecondEdition: Bool = false) async throws {
        let web = app.webViews.firstMatch
        // WKWebView can take over a minute to expose the listener on a cold simulator.
        tap(web.buttons["Browse"], timeout: 120)
        let title = "Fixture \(item)"
        let searchLabel = NSPredicate(format: "label == %@ OR placeholderValue == %@",
                                      "Search audiobooks", "Search any audiobook…")
        let searchField = web.searchFields.matching(searchLabel).firstMatch
        let search = searchField.waitForExistence(timeout: 3)
            ? searchField : web.textFields.matching(searchLabel).firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 15))
        if web.buttons["Clear search"].exists { web.buttons["Clear search"].tap() }
        search.tap()
        search.typeText(title)
        tap(web.buttons.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch)

        if chooseSecondEdition {
            tap(web.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Narrator Two")).firstMatch)
        }
        tap(web.buttons["Import & Play"])
        XCTAssertTrue(web.staticTexts["Fixture downloading"].waitForExistence(timeout: 10))
        let asins = try await eventually("fixture receives the import") { try await self.state().jobs[item]?.job.asins }
        XCTAssertEqual(asins, [chooseSecondEdition ? "SECOND" : "FIRST"])
    }

    @MainActor
    private func tap(_ element: XCUIElement, timeout: TimeInterval = 15,
                     file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "Missing \(element)", file: file, line: line)
        element.tap()
    }

    private struct Claim: Decodable, Equatable {
        var claimed: Bool
        var started: Bool
    }

    private struct Progress: Decodable {
        var currentTime: Double
        var changedAt: Int64
    }

    private struct State: Decodable {
        struct Saved: Decodable {
            struct Job: Decodable { var asins: [String] }
            var job: Job
        }

        var jobs: [String: Saved]
        var claims: [String: [Claim]]
        var plays: [String: Int]
        var progress: [String: Progress]
    }

    @MainActor
    private func eventually<T>(_ description: String, value: () async throws -> T?) async throws -> T {
        let deadline = Date().addingTimeInterval(25)
        repeat {
            if let result = try await value() { return result }
            try await Task.sleep(for: .milliseconds(250))
        } while Date() < deadline
        throw AcceptanceTimeout(description)
    }

    private struct AcceptanceTimeout: LocalizedError {
        let description: String
        init(_ description: String) { self.description = description }
        var errorDescription: String? { "Timed out waiting for \(description)" }
    }

    private func state() async throws -> State {
        let data = try await fetch("/fixture/state", method: "GET", body: nil)
        return try JSONDecoder().decode(State.self, from: data)
    }

    private func request(_ path: String, method: String, body: [String: Any]? = nil) async throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: await fetch(path, method: method, body: body)) as? [String: Any] ?? [:]
    }

    private func fetch(_ path: String, method: String, body: [String: Any]?) async throws -> Data {
        let url = try XCTUnwrap(URL(string: address + path))
        var request = URLRequest(url: url, timeoutInterval: 5)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, path)
        return data
    }
}
