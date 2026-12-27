import XCTest

final class LinkshelfUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testSwipeArchiveUndoAndOpen() throws {
        let app = launchDemo()
        let row = app.descendants(matching: .any)["item-demo-1"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        if !row.isHittable { app.swipeUp() }
        row.swipeLeft()
        let undo = app.buttons["元に戻す"]
        XCTAssertTrue(undo.waitForExistence(timeout: 3))
        XCTAssertFalse(row.exists)
        undo.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(app.staticTexts["要点"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testRightSwipeFavoritesWithoutLeavingList() throws {
        let app = launchDemo()
        let lists = app.tabBars.buttons["リスト"]
        XCTAssertTrue(lists.waitForExistence(timeout: 10))
        lists.tap()
        let list = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Cloudflare")).firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        list.tap()
        let row = app.descendants(matching: .any)["item-demo-2"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        XCTAssertTrue(row.isHittable)
        row.press(forDuration: 1)
        XCTAssertTrue(app.buttons["お気に入りを解除"].waitForExistence(timeout: 5))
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
        let app = launchDemo()

        let homeTab = app.tabBars.buttons["ホーム"]
        XCTAssertTrue(homeTab.waitForExistence(timeout: 10))
        let card = app.buttons["resurface-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        attachScreenshot(named: "01-home")
        card.tap()
        XCTAssertTrue(app.buttons["ブラウザで開く"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["save-url-button"].waitForExistence(timeout: 5))
        XCTAssertFalse(card.exists)

        let save = app.buttons["save-url-button"]
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        save.tap()
        let input = app.textFields["save-url-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        attachScreenshot(named: "05-save")
        app.buttons["キャンセル"].tap()
        let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: input)
        XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 5), .completed)

        let listsTab = app.tabBars.buttons["リスト"]
        if listsTab.exists {
            listsTab.tap()
            attachScreenshot(named: "02-lists")
        }

        let settingsTab = app.tabBars.buttons["設定"]
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 5))
        settingsTab.tap()
        attachScreenshot(named: "03-settings")
        let aiSettings = app.buttons["ai-settings-link"]
        XCTAssertTrue(aiSettings.waitForExistence(timeout: 5))
        aiSettings.tap()
        XCTAssertTrue(app.navigationBars["AI の設定"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["稼働中"].waitForExistence(timeout: 5))
        let modes = app.segmentedControls.firstMatch
        XCTAssertTrue(modes.buttons["標準"].isSelected)
        modes.buttons["じっくり"].tap()
        XCTAssertTrue(modes.buttons["じっくり"].isSelected)
        attachScreenshot(named: "06-ai-settings")

        homeTab.tap()
        let first = app.descendants(matching: .any)["item-demo-1"]
        if !first.isHittable { app.swipeUp() }
        XCTAssertTrue(first.isHittable)
        first.tap()
        XCTAssertTrue(app.staticTexts["要点"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["X アプリで開く"].waitForExistence(timeout: 5))
        attachScreenshot(named: "04-detail")

        let related = app.descendants(matching: .any)["related-demo-2"]
        for _ in 0..<4 {
            if related.isHittable && app.staticTexts["関連記事"].isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(related.isHittable)
        XCTAssertTrue(app.staticTexts["関連記事"].isHittable)
        attachScreenshot(named: "09-related")
        related.tap()
        XCTAssertTrue(app.buttons["ブラウザで開く"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["X アプリで開く"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func launchDemo() -> XCUIApplication {
        let app = XCUIApplication()
        // 前回の撮影が途中で終了しても、起動時は必ず新しい順にする。
        app.launchArguments = ["-demo-mode", "-linkshelf.itemOrder", "newest"]
        app.launch()
        return app
    }

    @MainActor
    func testCaptureOrderScreens() throws {
        let app = launchDemo()
        let menu = app.buttons["item-order-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))

        func selectOrder(_ title: String, captureMenu: Bool = false) {
            menu.tap()
            let option = app.buttons.matching(NSPredicate(format: "label == %@", title)).firstMatch
            XCTAssertTrue(option.waitForExistence(timeout: 5))
            if captureMenu { attachScreenshot(named: "07-order-menu") }
            option.tap()
            let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: option)
            let changed = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "value == %@", title),
                object: menu
            )
            XCTAssertEqual(XCTWaiter.wait(for: [closed, changed], timeout: 5), .completed)
        }

        selectOrder("古い順", captureMenu: true)
        attachScreenshot(named: "08-home-oldest")
        XCTAssertTrue(app.buttons["resurface-card"].exists)
        app.buttons["今日は表示しない"].tap()
        selectOrder("新しい順")
        XCTAssertFalse(app.buttons["resurface-card"].exists)
    }

    @MainActor
    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
