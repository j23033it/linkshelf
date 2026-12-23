import Foundation
import XCTest
@testable import LinkshelfCore

private final class StubTransport: HTTPTransport, @unchecked Sendable {
    var capturedRequests: [URLRequest] = []
    let handler: @Sendable (URLRequest) throws -> (Data, Int)

    init(handler: @escaping @Sendable (URLRequest) throws -> (Data, Int)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        capturedRequests.append(request)
        let (data, status) = try handler(request)
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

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
            for: [
                ItemTagRef(id: "1", name: "AI"),
                ItemTagRef(id: "2", name: "iOS"),
                ItemTagRef(id: "3", name: "SwiftUI"),
                ItemTagRef(id: "4", name: "Haptics"),
            ],
            counts: counts,
            limit: 2
        )
        XCTAssertEqual(visible.map(\.name), ["Haptics", "SwiftUI"])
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
          "tags": [{"id": "t1", "name": "Cloudflare"}, {"id": "t2", "name": "D1"}],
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
        XCTAssertEqual(item.tags.map(\.name), ["Cloudflare", "D1"])
        XCTAssertFalse(item.isAwaitingFirstSummary)
        XCTAssertTrue(item.favorite)
        XCTAssertFalse(item.read)
    }

    func testPKCESHA256MatchesRFC7636VectorAndCallbackParsing() throws {
        // RFC 7636 Appendix B test vector
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        let expectedChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        XCTAssertEqual(PKCEAuthRequest.sha256Base64URL(verifier), expectedChallenge)
        XCTAssertEqual(PKCEAuthRequest.base64URLEncode(PKCEAuthRequest.pureSwiftSHA256(Data(verifier.utf8))), expectedChallenge)

        let auth = PKCEAuthRequest(codeVerifier: verifier, state: "state1234567890abcdef")
        let authorizeURL = auth.authorizeURL(baseURL: LinkshelfConfig.productionBaseURL)
        XCTAssertEqual(
            authorizeURL.absoluteString,
            "https://linkshelf.0030514.xyz/auth/mobile?code_challenge=\(expectedChallenge)&state=state1234567890abcdef"
        )

        let code = String(repeating: "a", count: 43)
        let validCallback = URL(string: "linkshelf://auth/callback?code=\(code)&state=state1234567890abcdef")!
        XCTAssertEqual(try auth.extractCallbackCode(from: validCallback), code)

        let wrongState = URL(string: "linkshelf://auth/callback?code=\(code)&state=wrongstate")!
        XCTAssertThrowsError(try auth.extractCallbackCode(from: wrongState)) { error in
            XCTAssertEqual(error as? PKCEError, .stateMismatch)
        }
    }

    func testAPIClientExchangesCodeAndFetchesItems() async throws {
        let transport = StubTransport { request in
            let path = request.url?.path ?? ""
            if path == "/api/auth/mobile/exchange" {
                let json = #"{"token":"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","expires_at":1800000000000}"#
                return (Data(json.utf8), 200)
            }
            if path == "/api/items" {
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-token")
                let json = #"{"items":[],"next_cursor":null}"#
                return (Data(json.utf8), 200)
            }
            return (Data(#"{"error":"unauthorized"}"#.utf8), 401)
        }

        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let exchange = try await client.exchangeMobileCode(
            code: String(repeating: "c", count: 43),
            codeVerifier: String(repeating: "v", count: 64)
        )
        XCTAssertEqual(exchange.token.count, 43)

        let page = try await client.fetchItems(token: "test-token", filter: .unread)
        XCTAssertEqual(page.items, [])
        XCTAssertNil(page.nextCursor)
        XCTAssertTrue(transport.capturedRequests.last?.url?.query?.contains("filter=unread") == true)

        do {
            _ = try await client.checkSession(token: "expired")
            XCTFail("Expected unauthorized")
        } catch let error as LinkshelfAPIError {
            XCTAssertEqual(error, .unauthorized)
        }
    }

    func testDetailDecodesServerFieldsAndWatermark() throws {
        let json = """
        {
          "id":"i", "kind":"x", "url":"https://x.com/a/status/1", "canonical_url":"https://x.com/i/status/1",
          "created_at":100, "published_at":90, "read_at":null, "favorited_at":101, "thread_partial":true,
          "status":"done", "fetch_status":"done", "content_text":"<b>本文</b>",
          "detail_summary":{"points":["要点"],"summary":"要約","hook":null},
          "tags":[{"id":"t","name":"iOS"}], "lists":[{"id":"l","name":"開発","icon":"📱","added_by":"user"}],
          "quoted_content":[{"post_id":"2","url":"https://x.com/i/status/2","author":{"screen_name":"a"},"text":"引用"}],
          "linked_content":[{"url":"https://example.com","title":"記事","site":"サイト"}],
          "addenda":[{"id":"a","text":"新着","source_url":"https://x.com/i/status/3","author":null,"created_at":123,"unread":true}],
          "addenda_watermark":{"from":[123,"a"],"to":[123,"a"],"ids":["a"]}
        }
        """
        let item = try JSONDecoder().decode(ItemDetail.self, from: Data(json.utf8))
        XCTAssertEqual(item.contentText, "<b>本文</b>")
        XCTAssertEqual(item.detailSummary?.points, ["要点"])
        XCTAssertEqual(item.lists.first?.addedBy, "user")
        XCTAssertEqual(item.quotedContent.first?.author?.screenName, "a")
        XCTAssertEqual(item.linkedContent.first?.site, "サイト")
        XCTAssertEqual(item.addenda.first?.unread, true)
        XCTAssertEqual(item.addendaWatermark?.from.createdAtMs, 123)
        XCTAssertEqual(item.addendaWatermark?.to.id, "a")
        XCTAssertEqual(item.addendaWatermark?.ids, ["a"])
    }

    func testWatermarkRoundTripAndReadBody() async throws {
        let json = #"{"from":[1700000000000,"a"],"to":[1700000000001,"b"],"ids":["a","b"]}"#
        let watermark = try JSONDecoder().decode(AddendaWatermark.self, from: Data(json.utf8))
        let encoded = try JSONEncoder().encode(watermark)
        XCTAssertEqual(try JSONDecoder().decode(AddendaWatermark.self, from: encoded), watermark)
        XCTAssertThrowsError(try JSONDecoder().decode(AddendaWatermarkPoint.self, from: Data(#"[1,"a",0]"#.utf8)))
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/items/i/read")
            let data = try XCTUnwrap(request.httpBody)
            let body = try JSONDecoder().decode([String: AddendaWatermark].self, from: data)
            XCTAssertEqual(body, ["watermark": watermark])
            return (Data(), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        try await client.markRead(token: "test", itemID: "i", watermark: watermark)
    }

    func testDemoDetailThroughClient() async throws {
        let detail = DemoFixtures.sampleDetail(for: "demo-1")
        XCTAssertTrue(detail.addenda.first?.unread == true)
        XCTAssertFalse(detail.quotedContent.isEmpty)
        XCTAssertFalse(detail.linkedContent.isEmpty)
        let transport = StubTransport { request in
            XCTAssertEqual(request.url?.path, "/api/items/demo-1")
            return (try JSONEncoder().encode(detail), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let result = try await client.fetchItemDetail(token: "test", itemID: detail.id)
        XCTAssertEqual(result, .item(detail))
    }

    func testDetailMergeAndPlainNotFound() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "GET")
            if request.url?.path == "/api/items/old" {
                return (Data(#"{"error":"not_found","merged_into":"new"}"#.utf8), 404)
            }
            return (Data(#"{"error":"not_found"}"#.utf8), 404)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let result = try await client.fetchItemDetail(token: "test", itemID: "old")
        XCTAssertEqual(result, .merged(into: "new"))
        do {
            _ = try await client.fetchItemDetail(token: "test", itemID: "missing")
            XCTFail("Expected notFound")
        } catch let error as LinkshelfAPIError {
            XCTAssertEqual(error, .notFound)
        }
    }

    func testDeleteAndResummarize() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test")
            switch request.url?.path {
            case "/api/items/i":
                XCTAssertEqual(request.httpMethod, "DELETE")
                return (Data(), 200)
            case "/api/items/i/resummarize":
                XCTAssertEqual(request.httpMethod, "POST")
                return (Data(), 202)
            case "/api/items/ok/resummarize": return (Data(), 200)
            case "/api/items/blocked/resummarize":
                return (Data(#"{"error":"resummary_unavailable"}"#.utf8), 409)
            default: throw LinkshelfAPIError.invalidResponse
            }
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        try await client.deleteItem(token: "test", itemID: "i")
        try await client.resummarizeItem(token: "test", itemID: "i")
        try await client.resummarizeItem(token: "test", itemID: "ok")
        do {
            try await client.resummarizeItem(token: "test", itemID: "blocked")
            XCTFail("Expected conflict")
        } catch let error as LinkshelfAPIError {
            XCTAssertEqual(error, .serverError(status: 409, code: "resummary_unavailable"))
        }
        XCTAssertEqual(transport.capturedRequests.count, 4)
        XCTAssertEqual(ErrorStrings.japaneseAIError("unknown"), "要約できませんでした。")
        XCTAssertEqual(ErrorStrings.japaneseFetchError("unknown"), "本文を取得できませんでした。")
    }
}
