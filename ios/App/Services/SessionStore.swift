import Foundation
import LinkshelfCore
import Observation

struct ArchiveToast: Identifiable, Equatable {
    let id = UUID()
    let itemID: String
    let archived: Bool
    let message: String
    let wasUnread: Bool
    let snapshotItem: ItemSummary?
    let hadUnreadAddenda: Bool
    var errorMessage: String?
}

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

    private(set) var sessionGeneration = 0
    private var resurfaceRequest = 0
    private var resurface: ResurfaceResponse?
    private var hiddenDay: String?
    private var openedDays: [String: String] = [:]
    private(set) var cardChanges = CardChanges()
    var activeDetailCount = 0
    private(set) var archiveToast: ArchiveToast?
    @ObservationIgnored private var toastTimer: Task<Void, Never>?
    private var resurfaceRevision = 0
    private var itemGeneration = 0
    var showOldestSaveNotice = false
    var authState: AuthState {
        didSet {
            resetSuggestions()
            itemGeneration += 1
            isLoading = false
            isLoadingMore = false
            showOldestSaveNotice = false
        }
    }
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

    var pendingSharedInput: String?
    var pendingOpenItemID: String?

    private var activeFilter: HomeFilter = .all
    private var activeQuery = ""
    private var hasLoadedInitialData = false

    init(preferences: AppPreferences, forceDemoMode: Bool = false) {
        self.preferences = preferences
        if forceDemoMode || preferences.demoModeEnabled {
            self.authState = .demo
            self.usageStatus = DemoFixtures.sampleAIUsage
            self.aiSettings = DemoFixtures.sampleAISettings
            self.items = preferences.itemOrder.sorted(DemoFixtures.sampleItems())
            self.lists = DemoFixtures.sampleLists
            self.tags = DemoFixtures.sampleTags
            self.hasLoadedInitialData = true
            loadDemoSuggestions()
        } else if KeychainStore.loadToken() != nil {
            self.authState = .signedIn
            syncSharedSession()
        } else {
            self.authState = .signedOut
            SharedSessionStore.clear()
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
            syncSharedSession()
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
        items = preferences.itemOrder.sorted(DemoFixtures.sampleItems())
        nextCursor = nil
        lists = DemoFixtures.sampleLists
        tags = DemoFixtures.sampleTags
        deletedItemIDs = []
        hasLoadedInitialData = true
        loadDemoSuggestions()
        SharedSessionStore.clear()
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
            syncSharedSession()
        } else {
            authState = .signedOut
            SharedSessionStore.clear()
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
        items = preferences.itemOrder.sorted(DemoFixtures.sampleItems())
        lists = DemoFixtures.sampleLists
        tags = DemoFixtures.sampleTags
        deletedItemIDs = []
        resetSuggestions()
        loadDemoSuggestions()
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
        SharedSessionStore.clear()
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

    func changeOrder(_ order: ItemOrder) async {
        guard order != preferences.itemOrder else { return }
        preferences.itemOrder = order
        showOldestSaveNotice = false
        nextCursor = nil
        if isDemoMode {
            items = order.sorted(items)
            return
        }
        items = []
        await reloadItems(filter: activeFilter, query: activeQuery)
    }

    private func beginItemRequest() -> Int {
        itemGeneration += 1
        isLoadingMore = false
        return itemGeneration
    }

    func refreshAll(filter: HomeFilter, query: String) async {
        if filter != activeFilter || query != activeQuery { nextCursor = nil }
        activeFilter = filter
        activeQuery = query
        if authState == .demo {
            return
        }
        guard let token = KeychainStore.loadToken() else {
            handleUnauthorized()
            return
        }

        refreshResurface(token: token)
        let snapshot = cardChanges.revision
        let request = beginItemRequest()
        let order = preferences.itemOrder
        isLoading = true
        loadErrorMessage = nil
        defer { if request == itemGeneration { isLoading = false } }

        let session = sessionGeneration
        let client = makeClient()
        do {
            async let statusTask: Void = refreshStatus(includeFailedPage: true)
            async let itemsTask = client.fetchItems(token: token, filter: filter, order: order, query: query)
            async let listsTask = client.fetchLists(token: token)
            async let tagsTask = client.fetchTags(token: token)
            let (page, fetchedLists, fetchedTags) = try await (itemsTask, listsTask, tagsTask)
            await statusTask
            guard session == sessionGeneration, !Task.isCancelled else { return }
            lists = fetchedLists
            tags = fetchedTags
            guard request == itemGeneration, !Task.isCancelled else { return }
            items = homeCards(page.items, since: snapshot)
            nextCursor = page.nextCursor
            hasLoadedInitialData = true
        } catch let error as LinkshelfAPIError {
            guard request == itemGeneration, !Task.isCancelled else { return }
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                loadErrorMessage = error.localizedMessage
            }
        } catch {
            guard request == itemGeneration, !Task.isCancelled else { return }
            loadErrorMessage = "データの読み込みに失敗しました。"
        }
    }

    func reloadItems(filter: HomeFilter, query: String) async {
        if filter != activeFilter || query != activeQuery { nextCursor = nil }
        activeFilter = filter
        activeQuery = query
        if authState == .demo {
            return
        }
        guard let token = KeychainStore.loadToken() else {
            handleUnauthorized()
            return
        }

        let snapshot = cardChanges.revision
        let request = beginItemRequest()
        let order = preferences.itemOrder
        isLoading = true
        loadErrorMessage = nil
        defer { if request == itemGeneration { isLoading = false } }

        do {
            let page = try await makeClient().fetchItems(token: token, filter: filter, order: order, query: query)
            guard request == itemGeneration, !Task.isCancelled else { return }
            items = homeCards(page.items, since: snapshot)
            nextCursor = page.nextCursor
            hasLoadedInitialData = true
        } catch let error as LinkshelfAPIError {
            guard request == itemGeneration, !Task.isCancelled else { return }
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                loadErrorMessage = error.localizedMessage
            }
        } catch {
            guard request == itemGeneration, !Task.isCancelled else { return }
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

        let snapshot = cardChanges.revision
        let request = beginItemRequest()
        isLoadingMore = true
        defer { if request == itemGeneration { isLoadingMore = false } }

        do {
            let page = try await makeClient().fetchItems(
                token: token,
                filter: activeFilter,
                order: preferences.itemOrder,
                query: activeQuery,
                cursor: cursor
            )
            guard request == itemGeneration, !Task.isCancelled else { return }
            let existingIDs = Set(items.map(\.id))
            items.append(contentsOf: homeCards(page.items, since: snapshot).filter { !existingIDs.contains($0.id) })
            nextCursor = page.nextCursor
        } catch let error as LinkshelfAPIError {
            guard request == itemGeneration, !Task.isCancelled else { return }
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
        let session = sessionGeneration
        do {
            let value = try await operation(makeClient(), token)
            guard session == sessionGeneration else { throw CancellationError() }
            return value
        } catch LinkshelfAPIError.unauthorized {
            guard session == sessionGeneration else { throw CancellationError() }
            handleUnauthorized()
            throw LinkshelfAPIError.unauthorized
        }
    }

    private func resetSuggestions() {
        sessionGeneration += 1
        resurfaceRequest += 1
        resurface = nil
        hiddenDay = nil
        openedDays = [:]
        toastTimer?.cancel()
        archiveToast = nil
        cardChanges = CardChanges()
        resurfaceRevision = 0
    }

    func serverDidChange() {
        resetSuggestions()
        itemGeneration += 1
        isLoading = false
        isLoadingMore = false
        if isDemoMode { loadDemoSuggestions() }
        syncSharedSession()
    }

    private func loadDemoSuggestions() {
        resurfaceRevision = cardChanges.revision
        resurface = ResurfaceResponse(day: ResurfaceResponse.jstDay(), item: items.first { $0.id == "demo-4" })
    }

    var resurfacedItem: ItemSummary? {
        guard let item = resurface?.visibleItem(hiddenDay: hiddenDay, deletedIDs: deletedItemIDs) else { return nil }
        let card = cardChanges.applying(to: item, since: resurfaceRevision)
        return card.archived ? nil : card
    }

    func hideResurface() {
        guard let day = resurface?.day else { return }
        hiddenDay = day
        if isSignedIn { preferences.hiddenResurfaceDay = day }
    }

    func openedArticle(_ id: String) {
        // The detail can arrive before the day's card.
        openedDays[id] = ResurfaceResponse.jstDay()
        if resurface?.item?.id == id { hideResurface() }
    }

    func refreshResurfaceIfNeeded() {
        guard isSignedIn, let day = resurface?.day, day != ResurfaceResponse.jstDay(),
              let token = KeychainStore.loadToken() else { return }
        refreshResurface(token: token)
    }

    private func refreshResurface(token: String) {
        resurfaceRequest += 1
        let request = resurfaceRequest
        let client = makeClient()
        // Independent of refreshAll's lifetime and loading indicator.
        Task {
            do {
                guard request == resurfaceRequest, isSignedIn else { return }
                let snapshot = cardChanges.revision
                let response = try await client.fetchResurface(token: token)
                guard request == resurfaceRequest, isSignedIn else { return }
                resurfaceRevision = snapshot
                resurface = response
                hiddenDay = preferences.hiddenResurfaceDay
                if let item = response.item, openedDays[item.id] == response.day { hideResurface() }
            } catch LinkshelfAPIError.unauthorized {
                if request == resurfaceRequest { handleUnauthorized() }
            } catch { /* Keep the previous card. */ }
        }
    }

    func relatedItems(for id: String) async throws -> [ItemSummary] {
        if isDemoMode {
            return items.filter { $0.id != id && $0.status == .done }
        }
        return try await authenticated { try await $0.fetchRelated(token: $1, itemID: id) }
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
            try await $0.fetchItems(token: $1, order: self.preferences.itemOrder, query: query, tag: tag, listID: listID, cursor: cursor)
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
        cardChanges.setRead(items.first { $0.id == id }?.read ?? read, id: id)
    }

    var hidesArchived: Bool {
        activeQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && activeFilter != .favorites
    }

    private func homeCards(_ cards: [ItemSummary], since revision: Int) -> [ItemSummary] {
        cards.map { cardChanges.applying(to: $0, since: revision) }
            .filter { !deletedItemIDs.contains($0.id) && !(hidesArchived && $0.archived) }
    }

    @discardableResult
    func setArchived(_ archived: Bool, id: String, restoreUnread: Bool = false,
                     showToast: Bool = true, source: ItemSummary? = nil,
                     restoreAddenda: Bool = false, wasUnread: Bool? = nil) async throws -> Bool {
        let snapshot = source ?? items.first { $0.id == id }
        let revision = cardChanges.revision
        var serverRead: Bool? = restoreUnread ? false : nil
        var unreadAddenda: Bool? = restoreUnread ? restoreAddenda : nil
        if !isDemoMode {
            let response = try await authenticated {
                try await $0.setArchived(token: $1, itemID: id, archived: archived, restoreUnread: restoreUnread)
            }
            guard response.ok, response.archived == archived else { throw LinkshelfAPIError.invalidResponse }
            serverRead = response.read
            unreadAddenda = response.hasUnreadAddenda
        }
        guard !deletedItemIDs.contains(id) else { throw CancellationError() }
        cardChanges.setArchived(archived, id: id, read: serverRead, hasUnreadAddenda: unreadAddenda)
        if let current = items.firstIndex(where: { $0.id == id }) {
            if !isDemoMode && hidesArchived && archived {
                items.remove(at: current)
            } else {
                items[current] = cardChanges.applying(to: items[current], since: revision)
            }
        } else if !archived, hidesArchived, !isDemoMode, let snapshot,
                  activeFilter == .all || restoreUnread || !(serverRead ?? snapshot.read) {
            let restored = cardChanges.applying(to: snapshot, since: revision)
            let beyondPage = nextCursor != nil && items.last.map { last in
                let key = (restored.createdAtMs, restored.id)
                let boundary = (last.createdAtMs, last.id)
                return preferences.itemOrder == .newest ? key < boundary : key > boundary
            } == true
            if !beyondPage {
                items.append(restored)
                items = preferences.itemOrder.sorted(items)
            }
        }
        if showToast {
            let toast = ArchiveToast(itemID: id, archived: archived,
                                     message: archived ? "アーカイブしました" : "ホームに戻しました",
                                     wasUnread: wasUnread ?? (snapshot?.read == false),
                                     snapshotItem: snapshot, hadUnreadAddenda: snapshot?.hasUnreadAddenda == true)
            toastTimer?.cancel()
            archiveToast = toast
            toastTimer = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(4500)) } catch { return }
                if self?.archiveToast?.id == toast.id { self?.archiveToast = nil }
            }
        }
        return archived
    }

    func dismissArchiveToast() {
        toastTimer?.cancel()
        archiveToast = nil
    }

    func undoArchiveToast() async {
        guard let toast = archiveToast else { return }
        dismissArchiveToast()
        let generation = sessionGeneration
        guard !deletedItemIDs.contains(toast.itemID) else { return }
        do {
            try await setArchived(!toast.archived, id: toast.itemID,
                                  restoreUnread: toast.archived && toast.wasUnread, showToast: false,
                                  source: toast.snapshotItem, restoreAddenda: toast.hadUnreadAddenda)
        } catch {
            guard generation == sessionGeneration, archiveToast == nil,
                  !deletedItemIDs.contains(toast.itemID) else { return }
            var retry = toast
            retry.errorMessage = "元に戻せませんでした。もう一度お試しください。"
            archiveToast = retry
            HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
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
        cardChanges.setFavorite(value, id: id)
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
        let session = sessionGeneration
        async let usage = try? authenticated { try await $0.fetchAIUsageStatus(token: $1) }
        var page: ItemsPageResponse?
        if includeFailedPage { page = try? await fetchFailedItems(cursor: nil) }
        let status = await usage
        guard session == sessionGeneration, isSignedIn, !Task.isCancelled else { return }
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

    func updateThinkingLevel(_ level: AIThinkingLevel) async throws {
        guard aiSettings?.aiThinkingLevel != level else { return }
        if !isDemoMode {
            try await authenticated { try await $0.updateAISettings(token: $1, request: .init(aiThinkingLevel: level)) }
        }
        aiSettings?.aiThinkingLevel = level
    }

    func saveAIKey(_ rawKey: String) async throws {
        let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (8...4096).contains(key.utf8.count), key.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw LinkshelfAPIError.serverError(status: 400, code: "invalid_api_key")
        }
        let suffix: String
        if isDemoMode {
            suffix = String(key.suffix(4))
        } else {
            suffix = try await authenticated { try await $0.saveAIKey(token: $1, key: key) }
        }
        aiSettings?.aiApiKeyLast4 = suffix
        lastAITest = nil
    }

    func deleteAIKey() async throws {
        if !isDemoMode { try await authenticated { try await $0.deleteAIKey(token: $1) } }
        aiSettings?.aiApiKeyLast4 = nil
        lastAITest = nil
    }

    func testAIConnection() async throws -> AITestResult {
        let suffix = aiSettings?.aiApiKeyLast4
        guard suffix != nil else { throw LinkshelfAPIError.serverError(status: 409, code: "ai_not_configured") }
        lastAITest = nil
        let result: AITestResult
        if isDemoMode {
            result = .init(ok: true, reason: "demo", httpStatus: 200, durationMs: 124)
        } else {
            result = try await authenticated { try await $0.testAIConnection(token: $1) }
            guard isSignedIn else { throw LinkshelfAPIError.unauthorized }
            try? await loadAISettings()
        }
        if isDemoMode || isSignedIn { lastAITest = result }
        return result
    }

    func resumeAI() async throws {
        if isDemoMode {
            usageStatus?.aiPaused = false
            usageStatus?.pauseReason = nil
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
                items.append(ItemSummary(id: id, kind: .web, titleSummary: nil, sourceTitle: url, author: nil,
                                         canonicalURL: url, createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
                                         status: .pending, fetchStatus: .pending))
                items = preferences.itemOrder.sorted(items)
                showOldestSaveNotice = preferences.itemOrder == .oldest
            }
            return SaveItemResponse(ok: true, id: id, duplicate: existing != nil, canonicalURL: url)
        }
        let result = try await authenticated { try await $0.saveItem(token: $1, url: url) }
        if !result.duplicate {
            showOldestSaveNotice = preferences.itemOrder == .oldest
            await refreshAll(filter: activeFilter, query: activeQuery)
        }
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

    func syncSharedSession() {
        guard !isDemoMode, let token = KeychainStore.loadToken() else {
            SharedSessionStore.clear()
            return
        }
        SharedSessionStore.save(
            SharedSessionCredentials(
                token: token,
                baseURL: preferences.serverEnvironment.baseURL.absoluteString,
                hapticsEnabled: preferences.hapticsEnabled,
                updatedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        )
    }

    func hasExistingIOSToken() async throws -> Bool {
        guard !isDemoMode else { return false }
        let tokens = try await authenticated { try await $0.fetchAPITokens(token: $1) }
        return tokens.contains { $0.purpose == "ios" }
    }

    func issueShareSetupKey() async throws -> String {
        let issued = try await authenticated { try await $0.issueAPIToken(token: $1, purpose: "ios") }
        return LinkshelfConfig.encodeShareSetupKey(
            token: issued.token,
            baseURL: preferences.serverEnvironment.baseURL
        )
    }

    @discardableResult
    func handleDeepLink(_ url: URL) -> Bool {
        guard let action = LinkshelfConfig.parseDeepLink(url) else { return false }
        switch action {
        case let .save(input):
            let extracted = SharePayloadExtractor.extract(urls: [], texts: [input])
            pendingSharedInput = extracted?.displayURL ?? input
            return true
        case let .openItem(id):
            pendingOpenItemID = id
            return true
        }
    }

    private func handleUnauthorized() {
        KeychainStore.deleteToken()
        SharedSessionStore.clear()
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
