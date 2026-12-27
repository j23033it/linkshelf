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
    func testArchiveStateAndUndo() throws {
        let json = #"{"id":"a","kind":"web","canonical_url":"https://example.com","created_at":100,"status":"done","favorite":true,"archived":true,"read":false}"#
        var card = try JSONDecoder().decode(ItemSummary.self, from: Data(json.utf8))
        XCTAssertTrue(card.archived)
        XCTAssertFalse(HomeFilter.all.matches(card))
        XCTAssertFalse(HomeFilter.unread.matches(card))
        XCTAssertTrue(HomeFilter.favorites.matches(card))
        let data = try JSONEncoder().encode(DemoFixtures.sampleDetail(for: card))
        XCTAssertEqual(try JSONDecoder().decode(ItemDetail.self, from: data).archivedAtMs, 100)
        card.archived = false
        card.hasUnreadAddenda = true
        var changes = CardChanges()
        changes.setArchived(true, id: card.id)
        let archived = changes.applying(to: card, since: 0)
        XCTAssertTrue(archived.archived && archived.read)
        XCTAssertFalse(archived.hasUnreadAddenda)
        XCTAssertEqual(changes.applying(to: card, since: changes.revision), card)
        let revision = changes.revision
        changes.setArchived(false, id: card.id, read: false, hasUnreadAddenda: true)
        let restored = changes.applying(to: archived, since: revision)
        XCTAssertFalse(restored.read)
        XCTAssertFalse(restored.archived)
        XCTAssertTrue(HomeFilter.unread.matches(restored))
        XCTAssertTrue(restored.hasUnreadAddenda)
    }

    func testArchiveRequest() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.path, "/api/items/a/archive")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer session")
            let body = try JSONDecoder().decode([String: Bool].self, from: XCTUnwrap(request.httpBody))
            XCTAssertEqual(body, ["archived": true])
            return (Data(#"{"ok":true,"archived":true,"archived_at":42,"read":true,"read_at":41}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let result = try await client.setArchived(token: "session", itemID: "a", archived: true, restoreUnread: true)
        XCTAssertTrue(result.ok && result.archived && result.read)
        XCTAssertEqual(result.archivedAtMs, 42)
        XCTAssertEqual(result.readAtMs, 41)
        XCTAssertFalse(result.hasUnreadAddenda)
    }

    func testUndoArchiveRequest() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "PUT")
            XCTAssertEqual(request.url?.path, "/api/items/a/archive")
            let body = try JSONDecoder().decode([String: Bool].self, from: XCTUnwrap(request.httpBody))
            XCTAssertEqual(body, ["archived": false, "restore_unread": true])
            let json = #"{"ok":true,"archived":false,"archived_at":null,"read":false,"read_at":null,"has_unread_addenda":true}"#
            return (Data(json.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let result = try await client.setArchived(token: "session", itemID: "a", archived: false, restoreUnread: true)
        XCTAssertFalse(result.archived)
        XCTAssertFalse(result.read)
        XCTAssertTrue(result.hasUnreadAddenda)
    }

    func testRelatedAndResurfaceRequests() async throws {
        let card = #"{"id":"b","kind":"web","canonical_url":"https://example.com","created_at":100,"status":"done","favorite":true}"#
        for empty in [false, true] {
            let transport = StubTransport { request in
                XCTAssertEqual(request.httpMethod, "GET")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer session")
                let json: String
                switch request.url?.path {
                case "/api/items/a/related":
                    json = empty ? #"{"items":[]}"# : #"{"items":[\#(card)]}"#
                case "/api/resurface":
                    json = empty ? #"{"day":"2026-12-26","item":null}"# : #"{"day":"2026-12-26","item":\#(card)}"#
                default:
                    XCTFail("Unexpected path")
                    throw LinkshelfAPIError.invalidResponse
                }
                return (Data(json.utf8), 200)
            }
            let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
            let related = try await client.fetchRelated(token: "session", itemID: "a")
            let response = try await client.fetchResurface(token: "session")
            XCTAssertEqual(transport.capturedRequests.map { $0.url!.path }, ["/api/items/a/related", "/api/resurface"])
            XCTAssertEqual(related.map(\.id), empty ? [] : ["b"])
            XCTAssertEqual(response.day, "2026-12-26")
            XCTAssertEqual(response.item, related.first)
            if !empty { XCTAssertEqual(response.item?.favorite, true) }
        }
    }

    func testCardChangesOnlyOverrideOlderSnapshots() {
        let items = DemoFixtures.sampleItems()
        var card = items[0]
        card.read = false
        card.hasUnreadAddenda = true
        card.favorite = true

        var changes = CardChanges()
        let before = changes.revision
        changes.setRead(true, id: card.id)
        let afterRead = changes.revision
        changes.setFavorite(false, id: card.id)

        let older = changes.applying(to: card, since: before)
        XCTAssertTrue(older.read)
        XCTAssertFalse(older.hasUnreadAddenda)
        XCTAssertFalse(older.favorite)

        let newer = changes.applying(to: card, since: afterRead)
        XCTAssertFalse(newer.read)
        XCTAssertTrue(newer.hasUnreadAddenda)
        XCTAssertFalse(newer.favorite)
        XCTAssertEqual(changes.applying(to: card, since: changes.revision), card)
        XCTAssertEqual(changes.applying(to: items[1], since: before), items[1])
    }

    func testResurfaceVisibilityAndJSTMidnight() throws {
        let midnight = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-31T15:00:00Z"))
        XCTAssertEqual(ResurfaceResponse.jstDay(at: midnight.addingTimeInterval(-1)), "2026-12-31")
        XCTAssertEqual(ResurfaceResponse.jstDay(at: midnight), "2027-01-01")
        let item = try XCTUnwrap(DemoFixtures.sampleItems().first)
        let response = ResurfaceResponse(day: "2027-01-01", item: item)
        XCTAssertEqual(response.visibleItem(hiddenDay: nil, deletedIDs: []), item)
        XCTAssertEqual(response.visibleItem(hiddenDay: "2026-12-31", deletedIDs: []), item)
        XCTAssertNil(response.visibleItem(hiddenDay: response.day, deletedIDs: []))
        XCTAssertNil(response.visibleItem(hiddenDay: nil, deletedIDs: [item.id]))
        XCTAssertNil(ResurfaceResponse(day: response.day, item: nil).visibleItem(hiddenDay: nil, deletedIDs: []))
    }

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

        let ascending = DateSectionFormatter.groupByDay(Array(items.reversed()), now: now, timeZone: jst)
        XCTAssertEqual(ascending.map(\.title), Array(sections.map(\.title).reversed()))
        XCTAssertEqual(ascending.flatMap(\.items).map(\.id), Array(items.map(\.id).reversed()))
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
        XCTAssertFalse(item.archived)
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
        XCTAssertFalse(transport.capturedRequests.last?.url?.query?.contains("order=") == true)
        _ = try await client.fetchItems(token: "test-token", filter: .unread, order: .oldest)
        XCTAssertTrue(transport.capturedRequests.last?.url?.query?.contains("order=oldest") == true)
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
        XCTAssertNil(item.archivedAtMs)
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

extension LinkshelfCoreTests {
    func testSaveNewAndDuplicate() async throws {
        for status in [201, 200] {
            let transport = StubTransport { request in
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.path, "/api/items")
                let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
                XCTAssertEqual(body, ["url": "https://example.com/"])
                let json = #"{"ok":true,"id":"i","duplicate":\#(status == 200),"canonical_url":"https://example.com"}"#
                return (Data(json.utf8), status)
            }
            let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
            let result = try await client.saveItem(token: "test", url: "https://example.com/")
            XCTAssertEqual(result, SaveItemResponse(ok: true, id: "i", duplicate: status == 200, canonicalURL: "https://example.com"))
        }
    }

    func testClassificationAndFailedPage() async throws {
        let transport = StubTransport { request in
            if request.httpMethod == "PUT" {
                XCTAssertEqual(request.url?.path, "/api/items/i/classification")
                let body = try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(request.httpBody))
                XCTAssertEqual(body, ["tags": ["Swift"], "list_ids": ["l"]])
                return (Data(), 200)
            }
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/items")
            XCTAssertEqual(request.url?.query, "status=failed&cursor=next")
            return (Data(#"{"items":[],"next_cursor":"more"}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        try await client.updateClassification(token: "test", itemID: "i", tags: ["Swift"], listIDs: ["l"])
        let page = try await client.fetchItems(token: "test", status: "failed", cursor: "next")
        XCTAssertEqual(page.nextCursor, "more")
    }

    func testListMutationsAndCountConflict() async throws {
        let transport = StubTransport { request in
            switch (request.httpMethod, request.url?.path) {
            case ("POST", "/api/lists"), ("PUT", "/api/lists/l"):
                let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
                XCTAssertEqual(body, ["name": "本", "icon": "📚", "description": "読む"])
                return (Data(#"{"id":"l"}"#.utf8), request.httpMethod == "POST" ? 201 : 200)
            case ("DELETE", "/api/lists/l"): return (Data(), 200)
            case ("POST", "/api/lists/l/delete-items"):
                let body = try JSONDecoder().decode([String: Int].self, from: XCTUnwrap(request.httpBody))
                if body == ["expected_count": 2] { return (Data(#"{"error":"list_changed"}"#.utf8), 409) }
                XCTAssertEqual(body, ["expected_count": 1])
                return (Data(#"{"deleted_ids":["i"],"deleted_items":1}"#.utf8), 200)
            default: throw LinkshelfAPIError.invalidResponse
            }
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let list = try await client.createList(token: "test", name: "本", icon: "📚", description: "読む")
        XCTAssertEqual(list.id, "l")
        try await client.updateList(token: "test", listID: list.id, name: "本", icon: "📚", description: "読む")
        do {
            _ = try await client.deleteListItems(token: "test", listID: list.id, expectedCount: 2)
            XCTFail("Expected list_changed")
        } catch let error as LinkshelfAPIError {
            XCTAssertEqual(error, .serverError(status: 409, code: "list_changed"))
            XCTAssertEqual(error.localizedMessage, ErrorStrings.japaneseAIError("list_changed"))
        }
        let deleted = try await client.deleteListItems(token: "test", listID: list.id, expectedCount: 1)
        XCTAssertEqual(deleted, DeleteListItemsResponse(deletedIDs: ["i"], deletedItems: 1))
        try await client.deleteList(token: "test", listID: list.id)
        XCTAssertEqual(transport.capturedRequests.count, 5)
    }

    func testTagSuggestionsAndApply() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "POST")
            if request.url?.path == "/api/tags/suggestions" {
                let json = """
                {"merges":[{"target":{"id":null,"name":"Swift","count":0},"sources":[{"id":"a","name":"swift","count":4}]}],
                 "renames":[{"from":{"id":"b","name":"ios","count":2},"to":"iOS"}]}
                """
                return (Data(json.utf8), 200)
            }
            XCTAssertEqual(request.url?.path, "/api/tags/apply")
            let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? NSDictionary
            let expected = #"{"merges":[{"target_name":"Swift","source_ids":["a"]}],"renames":[{"tag_id":"b","name":"iOS"}]}"#
            XCTAssertEqual(body, try JSONSerialization.jsonObject(with: Data(expected.utf8)) as? NSDictionary)
            return (Data(#"{"ok":true,"merged":1,"renamed":0,"skipped":1}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let suggestions = try await client.suggestTags(token: "test")
        let merge = try XCTUnwrap(suggestions.merges.first)
        XCTAssertNil(merge.target.id)
        XCTAssertEqual(merge.sources.first?.count, 4)
        let rename = try XCTUnwrap(suggestions.renames.first)
        let request = TagApplyRequest(merges: [.init(targetName: merge.target.name, sourceIDs: merge.sources.map(\.id))],
                                      renames: [.init(tagID: rename.from.id, name: rename.to)])
        let result = try await client.applyTagSuggestions(token: "test", request: request)
        XCTAssertEqual(result, TagApplyResponse(ok: true, merged: 1, renamed: 0, skipped: 1))
        XCTAssertEqual(transport.capturedRequests.count, 2)
    }

    func testAISettingsContract() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.url?.path, "/api/settings/ai")
            if request.httpMethod == "GET" {
                let json = """
                {"ai_model":"gemini-helium","ai_thinking_level":"medium","ai_api_key_last4":"4290",
                 "cost_limit_1h":0.5,"cost_limit_24h":2}
                """
                return (Data(json.utf8), 200)
            }
            XCTAssertEqual(request.httpMethod, "PUT")
            let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? NSDictionary
            XCTAssertEqual(body, ["ai_thinking_level": "low"] as NSDictionary)
            return (Data(#"{"ok":true}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let settings = try await client.fetchAISettings(token: "test")
        XCTAssertEqual(settings.aiThinkingLevel, .medium)
        XCTAssertEqual(settings.aiApiKeyLast4, "4290")
        XCTAssertEqual(settings.costLimit1h, 0.5)
        let legacy = Data(#"{"cost_limit_1h":0.5,"cost_limit_24h":2}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(AISettingsResponse.self, from: legacy).aiThinkingLevel, .low)
        try await client.updateAISettings(token: "test", request: .init(aiThinkingLevel: .low))
    }

    func testAIConnectionDiagnostics() async throws {
        for status in [200, 400, 409, 502] {
            let transport = StubTransport { request in
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.path, "/api/settings/ai/test")
                XCTAssertNil(request.url?.query)
                let ok = #"{"ok":true,"reason":"ok","http_status":200,"duration_ms":42,"unknown_usage_paths":[]}"#
                let failure = #"{"ok":false,"reason":"usage_unrecognized","error":"usage_unrecognized","http_status":200,"duration_ms":51,"unknown_usage_paths":["usage.new"]}"#
                return (Data((status == 200 ? ok : failure).utf8), status)
            }
            let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
            let result = try await client.testAIConnection(token: "test")
            XCTAssertEqual(result.ok, status == 200)
            XCTAssertEqual(result.httpStatus, 200)
            XCTAssertEqual(result.durationMs, status == 200 ? 42 : 51)
            XCTAssertEqual(result.unknownUsagePaths, status == 200 ? [] : ["usage.new"])
            XCTAssertEqual(transport.capturedRequests.count, 1)
        }
    }

    func testAIKeysAndLogoutAll() async throws {
        let transport = StubTransport { request in
            switch request.url?.path {
            case "/api/settings/ai/key":
                if request.httpMethod == "PUT" {
                    XCTAssertNil(request.url?.query)
                    let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
                    XCTAssertEqual(body, ["key": "fake4290"])
                    return (Data(#"{"ok":true,"last4":"4290"}"#.utf8), 200)
                }
                XCTAssertEqual(request.httpMethod, "DELETE")
                XCTAssertNil(request.url?.query)
                XCTAssertNil(request.httpBody)
            case "/api/auth/logout-all":
                XCTAssertEqual(request.httpMethod, "POST")
            default: XCTFail("Unexpected route")
            }
            return (Data(#"{"ok":true}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let suffix = try await client.saveAIKey(token: "test", key: "fake4290")
        XCTAssertEqual(suffix, "4290")
        try await client.deleteAIKey(token: "test")
        try await client.logoutAll(token: "test")
        XCTAssertEqual(transport.capturedRequests.count, 3)
    }

    func testUsageAndResume() async throws {
        let transport = StubTransport { request in
            let paused = request.url?.path == "/api/settings/ai/usage"
            XCTAssertEqual(request.httpMethod, paused ? "GET" : "POST")
            if !paused { XCTAssertEqual(request.url?.path, "/api/settings/ai/resume") }
            let json = """
            {"ai_paused":\(paused),"daily_limit_reached":false,"pause_reason":\(paused ? "\"cost_limit\"" : "null"),
             "today":2,"daily_limit":10,"failed_items":33,"hour":{"extra":true},"ok":true}
            """
            return (Data(json.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let usage = try await client.fetchAIUsageStatus(token: "test")
        XCTAssertTrue(usage.aiPaused)
        XCTAssertEqual(usage.pauseReason, "cost_limit")
        XCTAssertEqual(usage.failedItems, 33)
        XCTAssertNil(usage.hour)
        let fixture = try JSONEncoder().encode(DemoFixtures.sampleAIUsage)
        let full = try JSONDecoder().decode(AIUsageStatus.self, from: fixture)
        XCTAssertEqual(full.day?.calls, 42)
        let resumed = try await client.resumeAI(token: "test")
        XCTAssertFalse(resumed.aiPaused)
        XCTAssertNil(resumed.pauseReason)
        XCTAssertEqual(resumed.dailyLimit, 10)
    }

    func testSharePayloadExtractorHandlesURLsAndText() throws {
        let direct = SharePayloadExtractor.extract(
            urls: [URL(string: "https://example.com/article?id=1")!],
            texts: ["Example Article"]
        )
        XCTAssertEqual(direct, SharePayload(
            url: "https://example.com/article?id=1",
            text: nil,
            displayURL: "https://example.com/article?id=1"
        ))

        let xShare = SharePayloadExtractor.extract(
            urls: [],
            texts: ["すごい記事を見つけた https://x.com/user/status/123456?s=20"]
        )
        XCTAssertEqual(xShare?.url, nil)
        XCTAssertEqual(xShare?.text, "すごい記事を見つけた https://x.com/user/status/123456?s=20")
        XCTAssertEqual(xShare?.displayURL, "https://x.com/user/status/123456?s=20")

        let standalone = SharePayloadExtractor.extract(
            urls: [],
            texts: ["  https://linkshelf.0030514.xyz/guides/ios.html  "]
        )
        XCTAssertEqual(standalone?.url, "https://linkshelf.0030514.xyz/guides/ios.html")
        XCTAssertNil(standalone?.text)

        let noURL = SharePayloadExtractor.extract(
            urls: [URL(string: "file:///tmp/test.txt")!],
            texts: ["URL を含まないメモ"]
        )
        XCTAssertNil(noURL)
    }

    func testDeepLinkRoundTrip() throws {
        let saveURL = try XCTUnwrap(LinkshelfConfig.makeSaveDeepLink(input: "https://example.com/a?x=1&y=2"))
        XCTAssertEqual(LinkshelfConfig.parseDeepLink(saveURL), .save("https://example.com/a?x=1&y=2"))

        let itemURL = try XCTUnwrap(LinkshelfConfig.makeItemDeepLink(itemID: "item-123"))
        XCTAssertEqual(LinkshelfConfig.parseDeepLink(itemURL), .openItem("item-123"))

        XCTAssertNil(LinkshelfConfig.parseDeepLink(URL(string: "linkshelf://auth/callback?code=abc&state=123")!))
        XCTAssertNil(LinkshelfConfig.parseDeepLink(URL(string: "https://linkshelf.0030514.xyz/save")!))
    }

    func testSharedSessionStorePersistsAndResolvesALTAppGroups() throws {
        XCTAssertEqual(
            SharedSessionStore.resolveAppGroupIdentifier(
                bundleInfo: ["ALTAppGroups": ["group.xyz.0030514.linkshelf.ABC123"]]
            ),
            "group.xyz.0030514.linkshelf.ABC123"
        )
        XCTAssertEqual(
            SharedSessionStore.resolveAppGroupIdentifier(
                bundleInfo: [:],
                hostBundleInfo: ["ALTAppGroups": ["group.host.ABC123"]]
            ),
            "group.host.ABC123"
        )
        XCTAssertEqual(
            SharedSessionStore.resolveAppGroupIdentifier(bundleInfo: nil, hostBundleInfo: nil),
            LinkshelfConfig.appGroupIdentifier
        )

        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let creds = SharedSessionCredentials(
            token: "tok-123",
            baseURL: "https://linkshelf.0030514.xyz",
            hapticsEnabled: true,
            updatedAtMs: 1_700_000_000_000
        )
        XCTAssertTrue(SharedSessionStore.save(creds, in: tempDir))
        XCTAssertEqual(SharedSessionStore.load(from: tempDir), creds)

        SharedSessionStore.markShareSaved(at: 12345, in: tempDir)
        XCTAssertEqual(SharedSessionStore.consumeShareSavedTimestamp(in: tempDir), 12345)
        XCTAssertNil(SharedSessionStore.consumeShareSavedTimestamp(in: tempDir))

        SharedSessionStore.clear(in: tempDir)
        XCTAssertNil(SharedSessionStore.load(from: tempDir))
    }

    func testSaveSharedItemSendsURLOrText() async throws {
        let transport = StubTransport { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/items")
            let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            if body["url"] != nil {
                return (Data(#"{"ok":true,"id":"id-1","duplicate":false,"canonical_url":"https://example.com"}"#.utf8), 201)
            }
            XCTAssertEqual(body["text"], "メモ https://example.com/2")
            return (Data(#"{"ok":true,"id":"id-2","duplicate":true,"canonical_url":"https://example.com/2"}"#.utf8), 200)
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)

        let r1 = try await client.saveSharedItem(
            token: "tok",
            payload: SharePayload(url: "https://example.com", text: nil, displayURL: "https://example.com")
        )
        XCTAssertEqual(r1.id, "id-1")
        XCTAssertFalse(r1.duplicate)

        let r2 = try await client.saveSharedItem(
            token: "tok",
            payload: SharePayload(url: nil, text: "メモ https://example.com/2", displayURL: "https://example.com/2")
        )
        XCTAssertEqual(r2.id, "id-2")
        XCTAssertTrue(r2.duplicate)
    }

    func testShareSetupKeyAndIngestAPIs() async throws {
        let rawToken = String(repeating: "a", count: 43)
        XCTAssertTrue(LinkshelfConfig.isValidBearerToken(rawToken))
        XCTAssertFalse(LinkshelfConfig.isValidBearerToken("short"))
        XCTAssertFalse(LinkshelfConfig.isValidBearerToken(String(repeating: "!", count: 43)))

        let prodEncoded = LinkshelfConfig.encodeShareSetupKey(token: rawToken, baseURL: LinkshelfConfig.productionBaseURL)
        XCTAssertEqual(prodEncoded, rawToken)
        let parsedProd = LinkshelfConfig.parseShareSetupKey("  \(prodEncoded)\n")
        XCTAssertEqual(parsedProd?.token, rawToken)
        XCTAssertEqual(parsedProd?.baseURL, LinkshelfConfig.productionBaseURL)

        let devURL = URL(string: "http://localhost:5173")!
        let devEncoded = LinkshelfConfig.encodeShareSetupKey(token: rawToken, baseURL: devURL)
        let parsedDev = LinkshelfConfig.parseShareSetupKey(devEncoded)
        XCTAssertEqual(parsedDev?.token, rawToken)
        XCTAssertEqual(parsedDev?.baseURL, devURL)

        let transport = StubTransport { request in
            switch (request.httpMethod, request.url?.path) {
            case ("GET", "/api/tokens"):
                return (Data(#"[{"id":"t1","name":"ios","purpose":"ios","created_at":1000,"last_used_at":null}]"#.utf8), 200)
            case ("POST", "/api/tokens/ios"):
                return (Data(#"{"purpose":"ios","token":"\#(rawToken)"}"#.utf8), 201)
            case ("POST", "/api/ingest"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(rawToken)")
                let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
                XCTAssertEqual(body["url"], "https://example.com/ingest")
                return (Data(#"{"ok":true,"id":"ing-1","duplicate":false,"canonical_url":"https://example.com/ingest"}"#.utf8), 201)
            default:
                XCTFail("Unexpected route \(request.httpMethod ?? "") \(request.url?.path ?? "")")
                return (Data(), 500)
            }
        }
        let client = LinkshelfAPIClient(baseURL: LinkshelfConfig.productionBaseURL, transport: transport)
        let tokens = try await client.fetchAPITokens(token: "session-tok")
        XCTAssertEqual(tokens.count, 1)
        XCTAssertEqual(tokens.first?.purpose, "ios")

        let issued = try await client.issueAPIToken(token: "session-tok", purpose: "ios")
        XCTAssertEqual(issued.token, rawToken)

        let ingested = try await client.ingestSharedItem(
            token: issued.token,
            payload: SharePayload(url: "https://example.com/ingest", text: nil, displayURL: "https://example.com/ingest")
        )
        XCTAssertEqual(ingested.id, "ing-1")
        XCTAssertFalse(ingested.duplicate)
    }
}
