import Foundation

public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, URLResponse)
}

public struct URLSessionHTTPTransport: HTTPTransport {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }
}

public enum LinkshelfAPIError: Error, Equatable, Sendable {
    case notFound
    case unauthorized
    case serverError(status: Int, code: String?)
    case invalidResponse
    case network(String)

    public var localizedMessage: String {
        switch self {
        case .notFound:
            return ErrorStrings.japaneseAIError("not_found")
        case .unauthorized:
            return "ログインの有効期限が切れました。もう一度ログインしてください。"
        case let .serverError(status, code):
            if let code {
                let message = ErrorStrings.japaneseAIError(code)
                if message != ErrorStrings.japaneseAIError(nil) { return message }
            }
            if code == "rate_limited" || status == 429 {
                return "連続して失敗したため一時的に停止しています。しばらく待ってからお試しください。"
            }
            return "サーバーエラーが発生しました（HTTP \(status)）。時間をおいてお試しください。"
        case .invalidResponse:
            return "サーバーからの応答を読み取れませんでした。"
        case .network:
            return "ネットワークに接続できませんでした。通信状態を確認してください。"
        }
    }
}

private struct ErrorEnvelope: Decodable {
    let error: String?
    let merged_into: String?
}

public struct LinkshelfAPIClient: Sendable {
    public let baseURL: URL
    private let transport: HTTPTransport

    public init(baseURL: URL, transport: HTTPTransport = URLSessionHTTPTransport()) {
        self.baseURL = baseURL
        self.transport = transport
    }

    public func exchangeMobileCode(code: String, codeVerifier: String) async throws -> MobileTokenExchangeResponse {
        struct Payload: Encodable {
            let code: String
            let code_verifier: String
        }
        let body = try JSONEncoder().encode(Payload(code: code, code_verifier: codeVerifier))
        let data = try await send(path: "/api/auth/mobile/exchange", method: "POST", token: nil, body: body)
        return try decode(MobileTokenExchangeResponse.self, from: data)
    }

    public func checkSession(token: String) async throws -> Bool {
        let data = try await send(path: "/api/me", method: "GET", token: token)
        return try decode(AuthMeResponse.self, from: data).authenticated
    }

    public func logout(token: String) async throws {
        _ = try await send(path: "/api/auth/logout", method: "POST", token: token)
    }

    public func fetchItems(
        token: String,
        filter: HomeFilter = .all,
        order: ItemOrder = .newest,
        query: String? = nil,
        tag: String? = nil,
        listID: String? = nil,
        status: String? = nil,
        cursor: String? = nil
    ) async throws -> ItemsPageResponse {
        var queryItems: [URLQueryItem] = []
        if order == .oldest { queryItems.append(URLQueryItem(name: "order", value: order.rawValue)) }
        if let filterValue = filter.queryValue {
            queryItems.append(URLQueryItem(name: "filter", value: filterValue))
        }
        if let query, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append(URLQueryItem(name: "q", value: query))
        }
        if let tag, !tag.isEmpty {
            queryItems.append(URLQueryItem(name: "tag", value: tag))
        }
        if let listID, !listID.isEmpty {
            queryItems.append(URLQueryItem(name: "list", value: listID))
        }
        if let status { queryItems.append(URLQueryItem(name: "status", value: status)) }
        if let cursor, !cursor.isEmpty {
            queryItems.append(URLQueryItem(name: "cursor", value: cursor))
        }
        let data = try await send(path: "/api/items", method: "GET", queryItems: queryItems, token: token)
        return try decode(ItemsPageResponse.self, from: data)
    }

    public func fetchRelated(token: String, itemID: String) async throws -> [ItemSummary] {
        let data = try await send(path: "/api/items/\(encodePathSegment(itemID))/related", method: "GET", token: token)
        return try decode(ItemsPageResponse.self, from: data).items
    }

    public func fetchResurface(token: String) async throws -> ResurfaceResponse {
        let data = try await send(path: "/api/resurface", method: "GET", token: token)
        return try decode(ResurfaceResponse.self, from: data)
    }

    public func fetchLists(token: String) async throws -> [ListSummary] {
        let data = try await send(path: "/api/lists", method: "GET", token: token)
        return try decode([ListSummary].self, from: data)
    }

    public func fetchTags(token: String, sortByName: Bool = false) async throws -> [TagSummary] {
        let queryItems = sortByName ? [URLQueryItem(name: "sort", value: "name")] : []
        let data = try await send(path: "/api/tags", method: "GET", queryItems: queryItems, token: token)
        return try decode([TagSummary].self, from: data)
    }

    public func fetchItemDetail(token: String, itemID: String) async throws -> ItemDetailResult {
        do {
            let data = try await send(path: "/api/items/\(encodePathSegment(itemID))", method: "GET", token: token)
            return .item(try decode(ItemDetail.self, from: data))
        } catch let MergeRedirect.target(id) {
            return .merged(into: id)
        }
    }

    private enum MergeRedirect: Error {
        case target(String)
    }

    public func deleteItem(token: String, itemID: String) async throws {
        _ = try await send(path: "/api/items/\(encodePathSegment(itemID))", method: "DELETE", token: token)
    }

    public func resummarizeItem(token: String, itemID: String) async throws {
        _ = try await send(path: "/api/items/\(encodePathSegment(itemID))/resummarize", method: "POST",
                           token: token, accepted: [200, 202])
    }

    public func markRead(token: String, itemID: String, watermark: AddendaWatermark? = nil) async throws {
        let body = try watermark.map { try JSONEncoder().encode(["watermark": $0]) }
        _ = try await send(path: "/api/items/\(encodePathSegment(itemID))/read", method: "POST", token: token, body: body)
    }

    public func markUnread(token: String, itemID: String) async throws {
        _ = try await send(path: "/api/items/\(encodePathSegment(itemID))/read", method: "DELETE", token: token)
    }

    public func setArchived(token: String, itemID: String, archived: Bool,
                            restoreUnread: Bool = false) async throws -> ArchiveUpdateResponse {
        struct Payload: Encodable {
            let archived: Bool
            let restore_unread: Bool?
        }
        let body = try JSONEncoder().encode(Payload(
            archived: archived, restore_unread: !archived && restoreUnread ? true : nil
        ))
        let data = try await send(
            path: "/api/items/\(encodePathSegment(itemID))/archive",
            method: "PUT",
            token: token,
            body: body
        )
        return try decode(ArchiveUpdateResponse.self, from: data)
    }

    public func setFavorite(token: String, itemID: String, favorite: Bool) async throws -> FavoriteUpdateResponse {
        struct Payload: Encodable { let favorite: Bool }
        let body = try JSONEncoder().encode(Payload(favorite: favorite))
        let data = try await send(
            path: "/api/items/\(encodePathSegment(itemID))/favorite",
            method: "PUT",
            token: token,
            body: body
        )
        return try decode(FavoriteUpdateResponse.self, from: data)
    }

    public func saveItem(token: String, url: String) async throws -> SaveItemResponse {
        let body = try JSONEncoder().encode(["url": url])
        let data = try await send(path: "/api/items", method: "POST", token: token, body: body, accepted: [200, 201])
        return try decode(SaveItemResponse.self, from: data)
    }

    public func saveSharedItem(token: String, payload: SharePayload) async throws -> SaveItemResponse {
        try await submitSharedItem(path: "/api/items", token: token, payload: payload)
    }

    public func ingestSharedItem(token: String, payload: SharePayload) async throws -> SaveItemResponse {
        try await submitSharedItem(path: "/api/ingest", token: token, payload: payload)
    }

    public func fetchAPITokens(token: String) async throws -> [APITokenSummary] {
        let data = try await send(path: "/api/tokens", method: "GET", token: token)
        return try decode([APITokenSummary].self, from: data)
    }

    public func issueAPIToken(token: String, purpose: String = "ios") async throws -> IssuedAPITokenResponse {
        let data = try await send(
            path: "/api/tokens/\(encodePathSegment(purpose))",
            method: "POST",
            token: token,
            accepted: [200, 201]
        )
        return try decode(IssuedAPITokenResponse.self, from: data)
    }

    private func submitSharedItem(path: String, token: String, payload: SharePayload) async throws -> SaveItemResponse {
        let bodyPayload: [String: String]
        if let url = payload.url {
            bodyPayload = ["url": url]
        } else if let text = payload.text {
            bodyPayload = ["text": text]
        } else {
            throw LinkshelfAPIError.serverError(status: 400, code: "invalid_url")
        }
        let body = try JSONEncoder().encode(bodyPayload)
        let data = try await send(path: path, method: "POST", token: token, body: body, accepted: [200, 201])
        return try decode(SaveItemResponse.self, from: data)
    }

    public func updateClassification(token: String, itemID: String, tags: [String], listIDs: [String]) async throws {
        let body = try JSONEncoder().encode(["tags": tags, "list_ids": listIDs])
        _ = try await send(path: "/api/items/\(encodePathSegment(itemID))/classification", method: "PUT", token: token, body: body)
    }

    public func createList(token: String, name: String, icon: String, description: String) async throws -> CreateListResponse {
        let body = try JSONEncoder().encode(["name": name, "icon": icon, "description": description])
        let data = try await send(path: "/api/lists", method: "POST", token: token, body: body)
        return try decode(CreateListResponse.self, from: data)
    }

    public func updateList(token: String, listID: String, name: String, icon: String, description: String) async throws {
        let body = try JSONEncoder().encode(["name": name, "icon": icon, "description": description])
        _ = try await send(path: "/api/lists/\(encodePathSegment(listID))", method: "PUT", token: token, body: body)
    }

    public func deleteList(token: String, listID: String) async throws {
        _ = try await send(path: "/api/lists/\(encodePathSegment(listID))", method: "DELETE", token: token)
    }

    public func deleteListItems(token: String, listID: String, expectedCount: Int) async throws -> DeleteListItemsResponse {
        let body = try JSONEncoder().encode(["expected_count": expectedCount])
        let data = try await send(path: "/api/lists/\(encodePathSegment(listID))/delete-items", method: "POST", token: token, body: body)
        return try decode(DeleteListItemsResponse.self, from: data)
    }

    public func suggestTags(token: String) async throws -> TagSuggestionsResponse {
        let data = try await send(path: "/api/tags/suggestions", method: "POST", token: token)
        return try decode(TagSuggestionsResponse.self, from: data)
    }

    public func applyTagSuggestions(token: String, request: TagApplyRequest) async throws -> TagApplyResponse {
        let body = try JSONEncoder().encode(request)
        let data = try await send(path: "/api/tags/apply", method: "POST", token: token, body: body)
        return try decode(TagApplyResponse.self, from: data)
    }

    public func fetchAISettings(token: String) async throws -> AISettingsResponse {
        let data = try await send(path: "/api/settings/ai", method: "GET", token: token)
        return try decode(AISettingsResponse.self, from: data)
    }

    public func updateAISettings(token: String, request: AISettingsUpdateRequest) async throws {
        _ = try await send(path: "/api/settings/ai", method: "PUT", token: token,
                           body: JSONEncoder().encode(request))
    }

    public func saveAIKey(token: String, key: String) async throws -> String {
        let data = try await send(path: "/api/settings/ai/key", method: "PUT",
                                  token: token,
                                  body: JSONEncoder().encode(["key": key]))
        let result = try decode(AIKeySaveResponse.self, from: data)
        guard result.ok, result.last4.count == 4 else { throw LinkshelfAPIError.invalidResponse }
        return result.last4
    }

    public func deleteAIKey(token: String) async throws {
        _ = try await send(path: "/api/settings/ai/key", method: "DELETE",
                           token: token)
    }

    public func testAIConnection(token: String) async throws -> AITestResult {
        let data = try await send(path: "/api/settings/ai/test", method: "POST",
                                  token: token,
                                  acceptTestDiagnostics: true)
        return try decode(AITestResult.self, from: data)
    }

    public func logoutAll(token: String) async throws {
        _ = try await send(path: "/api/auth/logout-all", method: "POST", token: token)
    }

    public func fetchAIUsageStatus(token: String) async throws -> AIUsageStatus {
        let data = try await send(path: "/api/settings/ai/usage", method: "GET", token: token)
        return try decode(AIUsageStatus.self, from: data)
    }

    public func resumeAI(token: String) async throws -> AIUsageStatus {
        let data = try await send(path: "/api/settings/ai/resume", method: "POST", token: token)
        return try decode(AIUsageStatus.self, from: data)
    }

    private func encodePathSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? value
    }

    private func send(
        path: String,
        method: String,
        queryItems: [URLQueryItem] = [],
        token: String?,
        body: Data? = nil,
        accepted: Set<Int>? = nil,
        acceptTestDiagnostics: Bool = false
    ) async throws -> Data {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        let basePath = components?.percentEncodedPath ?? ""
        let trimmedBase = basePath.hasSuffix("/") ? String(basePath.dropLast()) : basePath
        components?.percentEncodedPath = trimmedBase + path
        if !queryItems.isEmpty {
            components?.queryItems = queryItems
        }
        guard let url = components?.url else {
            throw LinkshelfAPIError.invalidResponse
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = acceptTestDiagnostics ? 30 : 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport.data(for: request)
        } catch {
            throw LinkshelfAPIError.network(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw LinkshelfAPIError.invalidResponse
        }
        if http.statusCode == 401 {
            throw LinkshelfAPIError.unauthorized
        }
        if http.statusCode == 404 {
            let envelope = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
            if method == "GET", envelope?.error == "not_found", let id = envelope?.merged_into, !id.isEmpty {
                throw MergeRedirect.target(id)
            }
            throw LinkshelfAPIError.notFound
        }
        if acceptTestDiagnostics, [400, 409, 502].contains(http.statusCode),
           let result = try? JSONDecoder().decode(AITestResult.self, from: data), !result.ok {
            return data
        }
        guard accepted?.contains(http.statusCode) ?? (200..<300).contains(http.statusCode) else {
            let code = (try? JSONDecoder().decode(ErrorEnvelope.self, from: data))?.error
            throw LinkshelfAPIError.serverError(status: http.statusCode, code: code)
        }
        return data
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw LinkshelfAPIError.invalidResponse
        }
    }
}
