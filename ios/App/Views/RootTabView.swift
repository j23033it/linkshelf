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
                .overlay(alignment: .bottom) {
                    if let toast = session.archiveToast {
                        HStack(spacing: 10) {
                            Text(toast.errorMessage ?? toast.message)
                                .fixedSize(horizontal: false, vertical: true)
                            Button(toast.errorMessage == nil ? "元に戻す" : "再試行") { Task { await session.undoArchiveToast() } }
                                .fontWeight(.semibold)
                                .padding(.vertical, 12)
                                .fixedSize()
                            Button { session.dismissArchiveToast() } label: {
                                Image(systemName: "xmark").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("閉じる")
                        }
                        .font(.subheadline)
                        .padding(.horizontal, 18)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22))
                        .shadow(color: .black.opacity(0.15), radius: 8, y: 3)
                        .padding(.horizontal, 12)
                        .padding(.bottom, session.activeDetailCount > 0 ? 144 : 64)
                        .id(toast.id)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .animation(.easeInOut(duration: 0.2), value: session.archiveToast?.id)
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
