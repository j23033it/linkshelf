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

    func markRead(_ id: String) async {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        let previous = items[index].read
        if !previous {
            items[index].read = true
        }
        HapticEngine.shared.impactLight(enabled: preferences.hapticsEnabled)

        guard authState == .signedIn, !previous, let token = KeychainStore.loadToken() else { return }
        do {
            try await makeClient().markRead(token: token, itemID: id)
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            } else if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].read = previous
            }
        } catch {
            if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].read = previous
            }
        }
    }

    func toggleRead(_ id: String) async {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        let previous = items[index].read
        let next = !previous
        items[index].read = next
        HapticEngine.shared.impactMedium(enabled: preferences.hapticsEnabled)

        guard authState == .signedIn, let token = KeychainStore.loadToken() else { return }
        do {
            if next {
                try await makeClient().markRead(token: token, itemID: id)
            } else {
                try await makeClient().markUnread(token: token, itemID: id)
            }
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                if let idx = items.firstIndex(where: { $0.id == id }) {
                    items[idx].read = previous
                }
                HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
            }
        } catch {
            if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].read = previous
            }
            HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
        }
    }

    func toggleFavorite(_ id: String) async {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        let previous = items[index].favorite
        let next = !previous
        items[index].favorite = next
        HapticEngine.shared.impactLight(enabled: preferences.hapticsEnabled)

        guard authState == .signedIn, let token = KeychainStore.loadToken() else { return }
        do {
            let response = try await makeClient().setFavorite(token: token, itemID: id, favorite: next)
            if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].favorite = response.favorite
            }
        } catch let error as LinkshelfAPIError {
            if error == .unauthorized {
                handleUnauthorized()
            } else {
                if let idx = items.firstIndex(where: { $0.id == id }) {
                    items[idx].favorite = previous
                }
                HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
            }
        } catch {
            if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].favorite = previous
            }
            HapticEngine.shared.error(enabled: preferences.hapticsEnabled)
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
