import XCTest

final class LinkshelfUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testCaptureLoginScreen() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-reset-auth"]
        app.launch()

        let loginButton = app.buttons["パスキーでログイン"]
        XCTAssertTrue(loginButton.waitForExistence(timeout: 10))
        attachScreenshot(named: "00-login")
    }

    @MainActor
    func testCapturePrimaryScreens() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo-mode"]
        app.launch()

        let homeTab = app.tabBars.buttons["ホーム"]
        XCTAssertTrue(homeTab.waitForExistence(timeout: 10))
        attachScreenshot(named: "01-home")

        let listsTab = app.tabBars.buttons["リスト"]
        if listsTab.exists {
            listsTab.tap()
            attachScreenshot(named: "02-lists")
        }

        let settingsTab = app.tabBars.buttons["設定"]
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 5))
        settingsTab.tap()
        attachScreenshot(named: "03-settings")

        homeTab.tap()
        let first = app.descendants(matching: .any)["item-demo-1"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        first.tap()
        XCTAssertTrue(app.staticTexts["要点"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["X アプリで開く"].waitForExistence(timeout: 5))
        attachScreenshot(named: "04-detail")
    }

    @MainActor
    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
