import LinkshelfCore
import SwiftUI

enum MainTab: String, Hashable {
    case home
    case lists
    case tags
    case settings
}

struct RootTabView: View {
    @Bindable var session: SessionStore
    @State private var selectedTab: MainTab = .home

    init(session: SessionStore) {
        self.session = session
        if let tabArgIndex = ProcessInfo.processInfo.arguments.firstIndex(of: "-tab"),
           ProcessInfo.processInfo.arguments.indices.contains(tabArgIndex + 1),
           let tab = MainTab(rawValue: ProcessInfo.processInfo.arguments[tabArgIndex + 1]) {
            _selectedTab = State(initialValue: tab)
        }
    }

    var body: some View {
        Group {
            if session.authState == .signedOut {
                LoginView(session: session)
            } else {
                TabView(selection: $selectedTab) {
                    HomeView(session: session)
                        .tabItem {
                            Label("ホーム", systemImage: "house")
                        }
                        .tag(MainTab.home)

                    ListsView(session: session)
                        .tabItem {
                            Label("リスト", systemImage: "folder")
                        }
                        .tag(MainTab.lists)

                    TagsView(session: session)
                        .tabItem {
                            Label("タグ", systemImage: "tag")
                        }
                        .tag(MainTab.tags)

                    SettingsView(session: session)
                        .tabItem {
                            Label("設定", systemImage: "gearshape")
                        }
                        .tag(MainTab.settings)
                }
                .onChange(of: selectedTab) { _, _ in
                    HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                }
            }
        }
        .onOpenURL { url in
            if session.handleDeepLink(url) {
                selectedTab = .home
            }
        }
    }
}
