import LinkshelfCore
import SwiftUI

enum MainTab: String, Hashable {
    case home
    case lists
    case tags
    case settings
}

struct RootTabView: View {
    @Bindable var preferences: AppPreferences
    @State private var selectedTab: MainTab = .home
    @State private var demoItems: [ItemSummary] = DemoFixtures.sampleItems()

    init(preferences: AppPreferences) {
        self.preferences = preferences
        if let tabArgIndex = ProcessInfo.processInfo.arguments.firstIndex(of: "-tab"),
           ProcessInfo.processInfo.arguments.indices.contains(tabArgIndex + 1),
           let tab = MainTab(rawValue: ProcessInfo.processInfo.arguments[tabArgIndex + 1]) {
            _selectedTab = State(initialValue: tab)
        }
    }

    var body: some View {
        TabView(selection: $selectedTab) {
            DemoHomeView(preferences: preferences, items: $demoItems)
                .tabItem {
                    Label("ホーム", systemImage: "house")
                }
                .tag(MainTab.home)

            DemoListsView(preferences: preferences)
                .tabItem {
                    Label("リスト", systemImage: "folder")
                }
                .tag(MainTab.lists)

            DemoTagsView(preferences: preferences)
                .tabItem {
                    Label("タグ", systemImage: "tag")
                }
                .tag(MainTab.tags)

            SettingsPreviewView(preferences: preferences, onResetDemoData: {
                demoItems = DemoFixtures.sampleItems()
                HapticEngine.shared.success(enabled: preferences.hapticsEnabled)
            })
            .tabItem {
                Label("設定", systemImage: "gearshape")
            }
            .tag(MainTab.settings)
        }
        .onChange(of: selectedTab) { _, _ in
            HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
        }
    }
}
