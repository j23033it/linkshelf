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
        KeychainStore.deleteToken()
        preferences.demoModeEnabled = false
        items = []
        nextCursor = nil
        lists = []
        tags = []
        deletedItemIDs = []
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
            async let itemsTask = client.fetchItems(token: token, filter: filter, query: query)
            async let listsTask = client.fetchLists(token: token)
            async let tagsTask = client.fetchTags(token: token)
            let (page, fetchedLists, fetchedTags) = try await (itemsTask, listsTask, tagsTask)
            items = page.items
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
            items = page.items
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
            items.append(contentsOf: page.items.filter { !existingIDs.contains($0.id) })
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
            return DemoFixtures.sampleDetail(for: item)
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
                if let listID, !DemoFixtures.sampleDetail(for: item).lists.contains(where: { $0.id == listID }) {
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
            tags = DemoFixtures.sampleTags.compactMap { tag in
                let count = items.filter { $0.tags.contains { $0.id == tag.id } }.count
                return count > 0 ? TagSummary(id: tag.id, name: tag.name, count: count) : nil
            }
            lists = DemoFixtures.sampleLists.map { list in
                let count = items.filter { DemoFixtures.sampleDetail(for: $0).lists.contains { $0.id == list.id } }.count
                return ListSummary(id: list.id, name: list.name, icon: list.icon, description: list.description, count: count)
            }
            return
        }
        do {
            let counts = try await authenticated { client, token in
                async let tags = client.fetchTags(token: token)
                async let lists = client.fetchLists(token: token)
                return try await (tags, lists)
            }
            (tags, lists) = counts
        } catch {
            // Keep the last counts if refreshing fails after a successful deletion.
        }
    }

    private func handleUnauthorized() {
        KeychainStore.deleteToken()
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
