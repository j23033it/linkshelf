import Foundation
import LinkshelfCore
import Observation

enum AuthState: Equatable {
    case signedOut
    case signedIn
    case demo
}

@MainActor
@Observable
final class SessionStore {
    let preferences: AppPreferences
    private let authCoordinator = MobileAuthCoordinator()

    var authState: AuthState
    var isAuthenticating = false
    var authErrorMessage: String?

    var items: [ItemSummary] = []
    var nextCursor: String?
    var lists: [ListSummary] = []
    var tags: [TagSummary] = []
    var deletedItemIDs: Set<String> = []

    var usageStatus: AIUsageStatus?
    var failedItemsCount = 0
    var classificationRevision = 0
    private var demoMembership: [String: Set<String>] = [:]
    var aiSettings: AISettingsResponse?
    var lastAITest: AITestResult?
    var aiBusy = false

    var isLoading = false
    var isLoadingMore = false
    var loadErrorMessage: String?

    private var activeFilter: HomeFilter = .all
    private var activeQuery = ""
    private var hasLoadedInitialData = false

    init(preferences: AppPreferences, forceDemoMode: Bool = false) {
        self.preferences = preferences
        if forceDemoMode || preferences.demoModeEnabled {
            self.authState = .demo
            self.usageStatus = DemoFixtures.sampleAIUsage
            self.aiSettings = DemoFixtures.sampleAISettings
            self.items = DemoFixtures.sampleItems()
            self.lists = DemoFixtures.sampleLists
            self.tags = DemoFixtures.sampleTags
            self.hasLoadedInitialData = true
        } else if KeychainStore.loadToken() != nil {
            self.authState = .signedIn
        } else {
            self.authState = .signedOut
        }
    }

    var isDemoMode: Bool {
        authState == .demo
    }

    var isSignedIn: Bool {
        authState == .signedIn
    }

    private func makeClient() -> LinkshelfAPIClient {
        LinkshelfAPIClient(baseURL: preferences.serverEnvironment.baseURL)
    }

    func signIn() async {
        guard !isAuthenticating else { return }
        isAuthenticating = true
        authErrorMessage = nil
        defer { isAuthenticating = false }

        do {
            let response = try await authCoordinator.signIn(baseURL: preferences.serverEnvironment.baseURL)
            guard KeychainStore.saveToken(response.token) else {
                authErrorMessage = "認証情報を端末へ保存できませんでした。"
                HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
                return
            }
            preferences.demoModeEnabled = false
            authState = .signedIn
            hasLoadedInitialData = false
            HapticEngine.shared.success(enabled: preferences.hapticsEnabled)
            await refreshAll(filter: .all, query: "")
        } catch let error as MobileAuthError {
            if let message = error.localizedMessage {
                authErrorMessage = message
                HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
            }
        } catch {
            authErrorMessage = "ログイン処理に失敗しました。もう一度お試しください。"
            HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
        }
    }

    func enterDemoMode() {
        preferences.demoModeEnabled = true
        authErrorMessage = nil
        loadErrorMessage = nil
        authState = .demo
        demoMembership = [:]
        usageStatus = DemoFixtures.sampleAIUsage
        aiSettings = DemoFixtures.sampleAISettings
        lastAITest = nil
        failedItemsCount = 0
        items = DemoFixtures.sampleItems()
        nextCursor = nil
        lists = DemoFixtures.sampleLists
        tags = DemoFixtures.sampleTags
        deletedItemIDs = []
        hasLoadedInitialData = true
        HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
    }

    func exitDemoMode() {
        preferences.demoModeEnabled = false
        usageStatus = nil
        aiSettings = nil
        lastAITest = nil
        failedItemsCount = 0
        deletedItemIDs = []
        items = []
        nextCursor = nil
        lists = []
        tags = []
        hasLoadedInitialData = false
        if KeychainStore.loadToken() != nil {
            authState = .signedIn
        } else {
            authState = .signedOut
        }
        HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
    }

    func resetDemoData() {
        guard authState == .demo else { return }
        demoMembership = [:]
        usageStatus = DemoFixtures.sampleAIUsage
        aiSettings = DemoFixtures.sampleAISettings
        lastAITest = nil
        failedItemsCount = 0
        items = DemoFixtures.sampleItems()
        lists = DemoFixtures.sampleLists
        tags = DemoFixtures.sampleTags
        deletedItemIDs = []
        HapticEngine.shared.success(enabled: preferences.hapticsEnabled)
    }

    func signOut() async {
        if let token = KeychainStore.loadToken() {
            let client = makeClient()
            try? await client.logout(token: token)
        }
        clearSignedInData()
    }

    func signOutAll() async throws {
        if isDemoMode { exitDemoMode(); return }
        try await authenticated { try await $0.logoutAll(token: $1) }
        clearSignedInData()
    }

    private func clearSignedInData() {
        KeychainStore.deleteToken()
        preferences.demoModeEnabled = false
        usageStatus = nil
        aiSettings = nil
        lastAITest = nil
        failedItemsCount = 0
        deletedItemIDs = []
        items = []
        nextCursor = nil
        lists = []
        tags = []
        loadErrorMessage = nil
        authErrorMessage = nil
        hasLoadedInitialData = false
        authState = .signedOut
        HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
    }

    func loadInitialIfNeeded(filter: HomeFilter, query: String) async {
        guard authState == .signedIn, !hasLoadedInitialData else { return }
        await refreshAll(filter: filter, query: query)
    }

    func refreshAll(filter: HomeFilter, query: String) async {
        activeFilter = filter
        activeQuery = query
        if authState == .demo {
            return
        }
        guard let token = KeychainStore.loadToken() else {
            handleUnauthorized()
            return
        }

        isLoading = true
        loadErrorMessage = nil
        defer { isLoading = false }

        let client = makeClient()
        do {
            async let statusTask: Void = refreshStatus(includeFailedPage: true)
            async let itemsTask = client.fetchItems(token: token, filter: filter, query: query)
            async let listsTask = client.fetchLists(token: token)
            async let tagsTask = client.fetchTags(token: token)
            let (page, fetchedLists, fetchedTags) = try await (itemsTask, listsTask, tagsTask)
            await statusTask
            guard isSignedIn, !Task.isCancelled else { return }
            items = page.items.filter { !deletedItemIDs.contains($0.id) }
            nextCursor = page.nextCursor
            lists = fetchedLists
            tags = fetchedTags
            hasLoadedInitialData = true
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                loadErrorMessage = error.localizedMessage
            }
        } catch {
            loadErrorMessage = "データの読み込みに失敗しました。"
        }
    }

    func reloadItems(filter: HomeFilter, query: String) async {
        activeFilter = filter
        activeQuery = query
        if authState == .demo {
            return
        }
        guard let token = KeychainStore.loadToken() else {
            handleUnauthorized()
            return
        }

        isLoading = true
        loadErrorMessage = nil
        defer { isLoading = false }

        do {
            let page = try await makeClient().fetchItems(token: token, filter: filter, query: query)
            items = page.items.filter { !deletedItemIDs.contains($0.id) }
            nextCursor = page.nextCursor
            hasLoadedInitialData = true
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                loadErrorMessage = error.localizedMessage
            }
        } catch {
            loadErrorMessage = "一覧の読み込みに失敗しました。"
        }
    }

    func loadMoreIfNeeded(currentItemID: String) async {
        guard authState == .signedIn,
              !isLoading,
              !isLoadingMore,
              let cursor = nextCursor,
              items.last?.id == currentItemID,
              let token = KeychainStore.loadToken() else {
            return
        }

        isLoadingMore = true
        defer { isLoadingMore = false }

        do {
            let page = try await makeClient().fetchItems(
                token: token,
                filter: activeFilter,
                query: activeQuery,
                cursor: cursor
            )
            let existingIDs = Set(items.map(\.id))
            items.append(contentsOf: page.items.filter { !existingIDs.contains($0.id) && !deletedItemIDs.contains($0.id) })
            nextCursor = page.nextCursor
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            }
        } catch {
            // Keep existing list visible; user can pull to refresh.
        }
    }

    private func authenticated<T: Sendable>(
        _ operation: (LinkshelfAPIClient, String) async throws -> T
    ) async throws -> T {
        guard isSignedIn, let token = KeychainStore.loadToken() else {
            throw LinkshelfAPIError.unauthorized
        }
        do {
            return try await operation(makeClient(), token)
        } catch LinkshelfAPIError.unauthorized {
            handleUnauthorized()
            throw LinkshelfAPIError.unauthorized
        }
    }

    func detail(for id: String) async throws -> ItemDetail {
        if isDemoMode {
            guard let item = items.first(where: { $0.id == id }) else { throw LinkshelfAPIError.notFound }
            var detail = DemoFixtures.sampleDetail(for: item)
            let ids = membership(for: item)
            detail.lists = lists.filter { ids.contains($0.id) }.map {
                ItemListRef(id: $0.id, name: $0.name, icon: $0.icon, addedBy: "user")
            }
            return detail
        }
        return try await authenticated { client, token in
            var target = id
            var visited = Set<String>()
            while visited.count < 4, visited.insert(target).inserted {
                switch try await client.fetchItemDetail(token: token, itemID: target) {
                case let .item(detail): return detail
                case let .merged(into): target = into
                }
            }
            throw LinkshelfAPIError.invalidResponse
        }
    }

    func filteredItems(tag: String?, listID: String?, query: String, cursor: String?) async throws -> ItemsPageResponse {
        if isDemoMode {
            let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let matches = items.filter { item in
                if let tag, !item.tags.contains(where: { $0.name == tag }) { return false }
                if let listID, !membership(for: item).contains(listID) {
                    return false
                }
                return term.isEmpty || item.displayTitle.localizedStandardContains(term)
                    || item.hook?.localizedStandardContains(term) == true
                    || item.tags.contains { $0.name.localizedStandardContains(term) }
            }
            return ItemsPageResponse(items: matches, nextCursor: nil)
        }
        return try await authenticated {
            try await $0.fetchItems(token: $1, query: query, tag: tag, listID: listID, cursor: cursor)
        }
    }

    func setRead(_ read: Bool, id: String, watermark: AddendaWatermark? = nil) async throws {
        if !isDemoMode {
            try await authenticated { client, token in
                if read {
                    try await client.markRead(token: token, itemID: id, watermark: watermark)
                } else {
                    try await client.markUnread(token: token, itemID: id)
                }
            }
        }
        if let index = items.firstIndex(where: { $0.id == id }) {
            if read && watermark != nil { items[index].hasUnreadAddenda = false }
            items[index].read = read && !items[index].hasUnreadAddenda
        }
    }

    func setFavorite(_ favorite: Bool, id: String) async throws -> Bool {
        HapticEngine.shared.impactLight(enabled: preferences.hapticsEnabled)
        var value = favorite
        if !isDemoMode {
            value = try await authenticated {
                try await $0.setFavorite(token: $1, itemID: id, favorite: favorite).favorite
            }
        }
        if let index = items.firstIndex(where: { $0.id == id }) {
            items[index].favorite = value
        }
        return value
    }

    func resummarizeItem(_ id: String) async throws {
        guard !isDemoMode else { return }
        try await authenticated { try await $0.resummarizeItem(token: $1, itemID: id) }
        await refreshStatus()
    }

    func deleteItem(_ id: String) async throws {
        if !isDemoMode {
            try await authenticated { try await $0.deleteItem(token: $1, itemID: id) }
        }
        deletedItemIDs.insert(id)
        items.removeAll { $0.id == id }
        await refreshCounts()
    }

    func refreshCounts() async {
        if isDemoMode {
            tags = Dictionary(grouping: items.flatMap(\.tags), by: \.id).values.compactMap { group in
                guard let tag = group.first else { return nil }
                return TagSummary(id: tag.id, name: tag.name, count: group.count)
            }
            lists = lists.map { list in
                let count = items.filter { membership(for: $0).contains(list.id) }.count
                return ListSummary(id: list.id, name: list.name, icon: list.icon, description: list.description, count: count)
            }
            return
        }
        do {
            async let status: Void = refreshStatus()
            let counts = try await authenticated { client, token in
                async let tags = client.fetchTags(token: token)
                async let lists = client.fetchLists(token: token)
                return try await (tags, lists)
            }
            (tags, lists) = counts
            await status
        } catch {
            // Keep the last counts if refreshing fails after a successful deletion.
        }
    }

    private func membership(for item: ItemSummary) -> Set<String> {
        demoMembership[item.id] ?? Set(DemoFixtures.sampleDetail(for: item).lists.map(\.id))
    }

    private func refreshStatus(includeFailedPage: Bool = false) async {
        guard isSignedIn else { return }
        async let usage = try? authenticated { try await $0.fetchAIUsageStatus(token: $1) }
        var page: ItemsPageResponse?
        if includeFailedPage { page = try? await fetchFailedItems(cursor: nil) }
        let status = await usage
        guard isSignedIn, !Task.isCancelled else { return }
        if let status { usageStatus = status }
        if let count = status?.failedItems ?? page?.items.count { failedItemsCount = count }
    }

    func fetchFailedItems(cursor: String?) async throws -> ItemsPageResponse {
        if isDemoMode { return ItemsPageResponse(items: [], nextCursor: nil) }
        return try await authenticated { try await $0.fetchItems(token: $1, status: "failed", cursor: cursor) }
    }

    func loadAISettings() async throws {
        guard !isDemoMode else { return }
        let settings = try await authenticated { try await $0.fetchAISettings(token: $1) }
        guard isSignedIn else { return }
        let usage = try await authenticated { try await $0.fetchAIUsageStatus(token: $1) }
        guard isSignedIn, !Task.isCancelled else { return }
        aiSettings = settings
        usageStatus = usage
        if let count = usage.failedItems { failedItemsCount = count }
    }

    func savePrimaryServiceAndKey(provider: AIProvider, model: String, apiKey: String) async throws {
        try await saveService(.primary, provider: provider, model: model, apiKey: apiKey)
    }

    func saveFallbackSettings(provider: AIProvider?, model: String, apiKey: String) async throws {
        try await saveService(.fallback, provider: provider, model: model, apiKey: apiKey)
    }

    private func saveService(_ slot: AIServiceSlot, provider: AIProvider?, model: String, apiKey: String) async throws {
        guard var settings = aiSettings else { throw LinkshelfAPIError.invalidResponse }
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard key.isEmpty || (provider != nil && (8...4096).contains(key.utf8.count)
            && key.utf8.allSatisfy({ (33...126).contains($0) })) else {
            throw LinkshelfAPIError.serverError(status: 400, code: "invalid_api_key")
        }
        guard provider == nil || model.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}\z"#,
                                              options: .regularExpression) != nil else {
            throw LinkshelfAPIError.serverError(status: 400, code: "invalid_ai_settings")
        }
        let primary = slot == .primary
        let oldProvider = primary ? settings.aiProvider : settings.aiFallbackProvider
        let oldModel = primary ? settings.aiModel : settings.aiFallbackModel
        let changed = provider != oldProvider || (provider != nil && model != oldModel)
        if isDemoMode {
            let suffix = key.isEmpty ? nil : String(key.suffix(4))
            if primary {
                settings.aiProvider = provider
                settings.aiModel = model
                settings.aiApiKeyLast4 = suffix ?? (provider == oldProvider ? settings.aiApiKeyLast4 : nil)
            } else {
                settings.aiFallbackProvider = provider
                if provider != nil { settings.aiFallbackModel = model }
                settings.aiFallbackApiKeyLast4 = suffix ?? (provider == oldProvider ? settings.aiFallbackApiKeyLast4 : nil)
            }
            aiSettings = settings
            return
        }
        let request = primary ? AISettingsUpdateRequest(aiProvider: provider, aiModel: model)
            : AISettingsUpdateRequest(aiFallbackProvider: .some(provider), aiFallbackModel: provider == nil ? nil : model)
        do {
            try await authenticated { client, token in
                if changed { try await client.updateAISettings(token: token, request: request) }
                if !key.isEmpty { _ = try await client.saveAIKey(token: token, slot: slot, key: key) }
            }
        } catch {
            if isSignedIn { try? await loadAISettings() }
            throw error
        }
        try await loadAISettings()
    }

    func deleteAIKey(slot: AIServiceSlot) async throws {
        if isDemoMode {
            if slot == .primary { aiSettings?.aiApiKeyLast4 = nil }
            else { aiSettings?.aiFallbackApiKeyLast4 = nil }
            return
        }
        try await authenticated { try await $0.deleteAIKey(token: $1, slot: slot) }
        try await loadAISettings()
    }

    func testAIConnection(slot: AIServiceSlot) async throws -> AITestResult {
        let suffix = slot == .primary ? aiSettings?.aiApiKeyLast4 : aiSettings?.aiFallbackApiKeyLast4
        guard suffix != nil else { throw LinkshelfAPIError.serverError(status: 409, code: "ai_not_configured") }
        let result: AITestResult
        if isDemoMode {
            result = .init(ok: true, reason: "demo", httpStatus: 200, durationMs: 124)
        } else {
            result = try await authenticated { try await $0.testAIConnection(token: $1, slot: slot) }
            guard isSignedIn else { throw LinkshelfAPIError.unauthorized }
            try? await loadAISettings()
        }
        if isDemoMode || isSignedIn { lastAITest = result }
        return result
    }

    func updateLimits(daily: Int, hour: Double, day: Double) async throws {
        guard (0...1_000_000).contains(daily), [hour, day].allSatisfy({ $0.isFinite && (0...1_000_000).contains($0) }) else {
            throw LinkshelfAPIError.serverError(status: 400, code: "invalid_ai_settings")
        }
        if isDemoMode {
            aiSettings?.dailyLimit = daily
            aiSettings?.costLimit1h = hour
            aiSettings?.costLimit24h = day
            usageStatus?.dailyLimit = daily
            let reached = (usageStatus?.today ?? 0) >= daily
            usageStatus?.dailyLimitReached = reached
            return
        }
        let request = AISettingsUpdateRequest(dailyLimit: daily, costLimit1h: hour, costLimit24h: day)
        try await authenticated { try await $0.updateAISettings(token: $1, request: request) }
        try await loadAISettings()
    }

    func updateModelPrice(provider: AIProvider, model: String, price: AIModelPrice) async throws {
        guard price.isValid else { throw LinkshelfAPIError.serverError(status: 400, code: "invalid_model_price") }
        if isDemoMode {
            aiSettings?.priceOverrides.removeAll { $0.provider == provider && $0.model == model }
            aiSettings?.priceOverrides.append(.init(provider: provider, model: model, price: price))
            return
        }
        try await authenticated { try await $0.updateAIModelPrice(token: $1, provider: provider, model: model, price: price) }
        try await loadAISettings()
    }

    func resumeAI() async throws {
        if isDemoMode {
            usageStatus?.aiPaused = false
            usageStatus?.pauseReason = nil
            aiSettings?.aiPaused = false
            aiSettings?.pauseReason = nil
            return
        }
        let status = try await authenticated { try await $0.resumeAI(token: $1) }
        usageStatus = status
        if let count = status.failedItems { failedItemsCount = count }
    }

    func saveURL(_ url: String) async throws -> SaveItemResponse {
        if isDemoMode {
            guard URL.webLink(url) != nil else { throw LinkshelfAPIError.serverError(status: 400, code: "invalid_url") }
            let existing = items.first { $0.canonicalURL == url }
            let id = existing?.id ?? UUID().uuidString
            if existing == nil {
                demoMembership[id] = []
                items.insert(ItemSummary(id: id, kind: .web, titleSummary: nil, sourceTitle: url, author: nil,
                                         canonicalURL: url, createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
                                         status: .pending, fetchStatus: .pending), at: 0)
            }
            return SaveItemResponse(ok: true, id: id, duplicate: existing != nil, canonicalURL: url)
        }
        let result = try await authenticated { try await $0.saveItem(token: $1, url: url) }
        if !result.duplicate { await refreshAll(filter: activeFilter, query: activeQuery) }
        return result
    }

    func updateClassification(itemID: String, tags names: [String], listIDs: [String]) async throws {
        if isDemoMode {
            demoMembership[itemID] = Set(listIDs)
        } else {
            try await authenticated {
                try await $0.updateClassification(token: $1, itemID: itemID, tags: names, listIDs: listIDs)
            }
            await refreshCounts()
        }
        if let index = items.firstIndex(where: { $0.id == itemID }) {
            let refs = names.map { name in
                ItemTagRef(id: tags.first { $0.name == name }?.id ?? UUID().uuidString, name: name)
            }
            items[index].tags = refs
        }
        if isDemoMode { await refreshCounts() }
        classificationRevision += 1
    }

    func createList(name: String, icon: String, description: String) async throws {
        if isDemoMode {
            lists.append(ListSummary(id: UUID().uuidString, name: name, icon: icon, description: description, count: 0))
            return
        }
        _ = try await authenticated { try await $0.createList(token: $1, name: name, icon: icon, description: description) }
        await refreshCounts()
    }

    func updateList(listID: String, name: String, icon: String, description: String) async throws {
        if !isDemoMode {
            try await authenticated {
                try await $0.updateList(token: $1, listID: listID, name: name, icon: icon, description: description)
            }
        }
        if let index = lists.firstIndex(where: { $0.id == listID }) {
            lists[index] = ListSummary(id: listID, name: name, icon: icon, description: description, count: lists[index].count)
        }
    }

    func deleteList(listID: String) async throws {
        if !isDemoMode { try await authenticated { try await $0.deleteList(token: $1, listID: listID) } }
        lists.removeAll { $0.id == listID }
    }

    func deleteListItems(listID: String, expectedCount: Int) async throws {
        let ids: [String]
        if isDemoMode {
            ids = items.filter { membership(for: $0).contains(listID) }.map(\.id)
            guard ids.count == expectedCount else { throw LinkshelfAPIError.serverError(status: 409, code: "list_changed") }
        } else {
            do {
                ids = try await authenticated {
                    try await $0.deleteListItems(token: $1, listID: listID, expectedCount: expectedCount).deletedIDs
                }
            } catch let error as LinkshelfAPIError {
                if error == .serverError(status: 409, code: "list_changed") { await refreshCounts() }
                throw error
            }
        }
        deletedItemIDs.formUnion(ids)
        items.removeAll { deletedItemIDs.contains($0.id) }
        await refreshCounts()
    }

    func suggestTags() async throws -> TagSuggestionsResponse {
        if isDemoMode { return TagSuggestionsResponse(merges: [], renames: []) }
        return try await authenticated { try await $0.suggestTags(token: $1) }
    }

    func applyTagSuggestions(_ request: TagApplyRequest) async throws -> TagApplyResponse {
        if isDemoMode { return TagApplyResponse(ok: true, merged: 0, renamed: 0, skipped: 0) }
        let result = try await authenticated { try await $0.applyTagSuggestions(token: $1, request: request) }
        await refreshCounts()
        classificationRevision += 1
        await reloadItems(filter: activeFilter, query: activeQuery)
        return result
    }

    private func handleUnauthorized() {
        KeychainStore.deleteToken()
        usageStatus = nil
        aiSettings = nil
        lastAITest = nil
        failedItemsCount = 0
        deletedItemIDs = []
        items = []
        nextCursor = nil
        lists = []
        tags = []
        hasLoadedInitialData = false
        authState = .signedOut
        authErrorMessage = LinkshelfAPIError.unauthorized.localizedMessage
        HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
    }
}
