import XCTest

final class PairingAcceptanceTests: XCTestCase {
    @MainActor
    func testChangeServerAndRestoreOriginalListener() async throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let first = "http://127.0.0.1:18998"
        let second = "http://127.0.0.1:18999"
        let link = try XCTUnwrap(URL(string: "audiostream://pair?url=http%3A%2F%2F127.0.0.1%3A18998"))
        app.open(link)
        confirm(first, in: app)
        signIn("alice", in: app)
        try await waitForHome(first, after: 0)
        checkProfile("alice", in: app)

        let change = app.webViews.buttons["Change server"]
        for _ in 0..<12 where !change.isHittable { app.webViews.firstMatch.swipeUp() }
        XCTAssertTrue(change.isHittable)
        change.tap()
        let field = app.textFields["https://audiostream.example.com"]
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: first.count) + second)
        app.buttons["Continue"].tap()
        confirm(second, in: app)
        signIn("bob", in: app)
        try await waitForHome(second, after: 0)
        checkProfile("bob", in: app)

        let beforeRestart = try await homeCount(second)
        app.terminate()
        app.launch()
        try await waitForHome(second, after: beforeRestart)
        checkProfile("bob", in: app)
        let beforeReturn = try await homeCount(first)
        app.open(link)
        confirm(first, in: app)
        try await waitForHome(first, after: beforeReturn)
        checkProfile("alice", in: app)
    }

    private func homeCount(_ address: String) async throws -> Int {
        let url = try XCTUnwrap(URL(string: address + "/fixture/authenticated-home-count"))
        let (data, _) = try await URLSession.shared.data(from: url)
        return try JSONDecoder().decode(Int.self, from: data)
    }

    private func waitForHome(_ address: String, after previousCount: Int) async throws {
        let deadline = Date().addingTimeInterval(150)
        repeat {
            if try await homeCount(address) > previousCount { return }
            try await Task.sleep(for: .seconds(1))
        } while Date() < deadline
        XCTFail("The listener did not load Home using the account cookie for " + address)
    }

    @MainActor
    private func confirm(_ address: String, in app: XCUIApplication) {
        let alert = app.alerts["Pair with this server?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 15))
        XCTAssertTrue(alert.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", address)).firstMatch.exists)
        alert.buttons["Pair using HTTP"].tap()
    }

    @MainActor
    private func signIn(_ name: String, in app: XCUIApplication) {
        let username = app.textFields["Username"]
        XCTAssertTrue(username.waitForExistence(timeout: 20))
        username.tap()
        let previous = username.value as? String ?? ""
        if previous != "Username" {
            username.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: previous.count))
        }
        username.typeText(name)
        let password = app.secureTextFields["Password"]
        password.tap()
        password.typeText("fixture")
        app.collectionViews.buttons["Sign in"].tap()
    }

    @MainActor
    private func checkProfile(_ name: String, in app: XCUIApplication) {
        let settings = app.webViews.firstMatch.buttons["Settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 120))
        settings.tap()
        XCTAssertTrue(app.webViews.staticTexts[name].firstMatch.waitForExistence(timeout: 20))
    }
}
