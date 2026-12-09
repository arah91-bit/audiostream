import XCTest

final class PairingAcceptanceTests: XCTestCase {
    @MainActor
    func testChangeServerAndRestoreOriginalListener() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let first = "http://127.0.0.1:18998"
        let second = "http://127.0.0.1:18999"
        let link = try XCTUnwrap(URL(string: "audiostream://pair?url=http%3A%2F%2F127.0.0.1%3A18998"))
        app.open(link)
        confirm(first, in: app)
        signIn("alice", in: app)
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
        checkProfile("bob", in: app)

        app.terminate()
        app.launch()
        checkProfile("bob", in: app)
        app.open(link)
        confirm(first, in: app)
        checkProfile("alice", in: app)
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
        let settings = app.webViews.buttons["Settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 120))
        settings.tap()
        XCTAssertTrue(app.webViews.staticTexts[name].firstMatch.waitForExistence(timeout: 20))
    }
}
