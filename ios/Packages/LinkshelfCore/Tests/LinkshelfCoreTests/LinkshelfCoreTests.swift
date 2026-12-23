import Foundation
import XCTest
@testable import LinkshelfCore

final class LinkshelfCoreTests: XCTestCase {
    func testValidateBaseURLAcceptsProductionAndLocalhost() {
        XCTAssertEqual(
            LinkshelfConfig.validateBaseURL("https://linkshelf.0030514.xyz/"),
            URL(string: "https://linkshelf.0030514.xyz")
        )
        XCTAssertEqual(
            LinkshelfConfig.validateBaseURL("http://localhost:5173/"),
            URL(string: "http://localhost:5173")
        )
        XCTAssertEqual(
            LinkshelfConfig.validateBaseURL("http://192.168.1.10:8787"),
            URL(string: "http://192.168.1.10:8787")
        )
    }

    func testValidateBaseURLRejectsInsecureRemoteAndCredentials() {
        XCTAssertNil(LinkshelfConfig.validateBaseURL("http://example.com"))
        XCTAssertNil(LinkshelfConfig.validateBaseURL("https://user:pass@linkshelf.0030514.xyz"))
        XCTAssertNil(LinkshelfConfig.validateBaseURL("ftp://linkshelf.0030514.xyz"))
        XCTAssertNil(LinkshelfConfig.validateBaseURL("   "))
    }

    func testDateSectionHeadingsFollowJapaneseRules() {
        let jst = TimeZone(identifier: "Asia/Tokyo")!
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = jst

        let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 24, hour: 10))!
        let today = calendar.date(from: DateComponents(year: 2026, month: 12, day: 24, hour: 1))!
        let yesterday = calendar.date(from: DateComponents(year: 2026, month: 12, day: 23, hour: 23))!
        let sameYear = calendar.date(from: DateComponents(year: 2026, month: 11, day: 10, hour: 12))!
        let lastYear = calendar.date(from: DateComponents(year: 2025, month: 10, day: 3, hour: 12))!

        XCTAssertEqual(DateSectionFormatter.heading(for: today, now: now, timeZone: jst), "今日")
        XCTAssertEqual(DateSectionFormatter.heading(for: yesterday, now: now, timeZone: jst), "昨日")
        XCTAssertEqual(DateSectionFormatter.heading(for: sameYear, now: now, timeZone: jst), "11月10日（火）")
        XCTAssertEqual(DateSectionFormatter.heading(for: lastYear, now: now, timeZone: jst), "2025年10月3日（金）")
    }

    func testGroupByDayPreservesOrderWithoutDuplicateHeaders() {
        let jst = TimeZone(identifier: "Asia/Tokyo")!
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = jst
        let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 24, hour: 18))!

        let items = DemoFixtures.sampleItems(now: now)
        let sections = DateSectionFormatter.groupByDay(items, now: now, timeZone: jst)

        XCTAssertEqual(sections.count, 3)
        XCTAssertEqual(sections[0].title, "今日")
        XCTAssertEqual(sections[0].items.count, 2)
        XCTAssertEqual(sections[1].title, "昨日")
        XCTAssertEqual(sections[1].items.count, 1)
        XCTAssertEqual(sections[2].items.count, 1)
    }

    func testVisibleTagsPrioritizesSpecificTagsByLowestCount() {
        let counts = ["AI": 40, "SwiftUI": 3, "Haptics": 3, "iOS": 12]
        let visible = DateSectionFormatter.visibleTags(
            for: ["AI", "iOS", "SwiftUI", "Haptics"],
            counts: counts,
            limit: 2
        )
        XCTAssertEqual(visible, ["Haptics", "SwiftUI"])
    }

    func testDecodeItemSummaryMatchesServerContract() throws {
        let json = """
        {
          "id": "abc-123",
          "kind": "web",
          "title_summary": "テスト記事の要約タイトル",
          "source_title": "元のタイトル",
          "author": null,
          "canonical_url": "https://www.example.com/post",
          "created_at": 1766500000000,
          "status": "done",
          "error": null,
          "fetch_status": "done",
          "fetch_error": null,
          "tags": ["Cloudflare", "D1"],
          "read": false,
          "favorite": true,
          "hook": "一番大事な結論",
          "thumbnail": "https://example.com/og.png",
          "has_unread_addenda": false
        }
        """

        let item = try JSONDecoder().decode(ItemSummary.self, from: Data(json.utf8))
        XCTAssertEqual(item.id, "abc-123")
        XCTAssertEqual(item.kind, .web)
        XCTAssertEqual(item.displayTitle, "テスト記事の要約タイトル")
        XCTAssertEqual(item.sourceSubtitle, "example.com")
        XCTAssertFalse(item.isAwaitingFirstSummary)
        XCTAssertTrue(item.favorite)
        XCTAssertFalse(item.read)
    }
}
