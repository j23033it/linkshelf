import LinkshelfCore
import SwiftUI

struct DemoHomeView: View {
    @Bindable var preferences: AppPreferences
    @Binding var items: [ItemSummary]

    @State private var filter: HomeFilter = .all
    @State private var searchText = ""

    private var tagCounts: [String: Int] {
        Dictionary(uniqueKeysWithValues: DemoFixtures.sampleTags.map { ($0.name, $0.count) })
    }

    private var filteredItems: [ItemSummary] {
        items.filter { item in
            guard filter.matches(item) else { return false }
            let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
            if query.isEmpty { return true }
            return item.displayTitle.localizedCaseInsensitiveContains(query)
                || (item.hook?.localizedCaseInsensitiveContains(query) ?? false)
                || item.tags.contains(where: { $0.localizedCaseInsensitiveContains(query) })
        }
    }

    private var sections: [DateSection] {
        DateSectionFormatter.groupByDay(filteredItems)
    }

    var body: some View {
        NavigationStack {
            List {
                if !preferences.demoModeEnabled {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Label("Phase 1 でログイン接続予定", systemImage: "person.badge.key")
                                .font(.headline)
                            Text("現在は Phase 0（ビルド・SideStore 自動更新の検証版）です。設定画面の開発メニューからデモデータモードを ON にすると操作や振動を試せます。")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 4)
                    }
                } else {
                    Section {
                        Picker("絞り込み", selection: $filter) {
                            ForEach(HomeFilter.allCases, id: \.self) { option in
                                Text(option.title).tag(option)
                            }
                        }
                        .pickerStyle(.segmented)
                        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                        .listRowBackground(Color.clear)
                    }

                    if sections.isEmpty {
                        ContentUnavailableView(
                            emptyTitle,
                            systemImage: "bookmark",
                            description: Text("フィルタを切り替えるか、設定からデモデータをリセットできます。")
                        )
                        .listRowBackground(Color.clear)
                    } else {
                        ForEach(sections) { section in
                            Section(section.title) {
                                ForEach(section.items) { item in
                                    ItemRowCard(
                                        item: item,
                                        visibleTags: DateSectionFormatter.visibleTags(
                                            for: item.tags,
                                            counts: tagCounts
                                        )
                                    )
                                    .contentShape(Rectangle())
                                    .onTapGesture {
                                        markRead(item.id)
                                    }
                                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                        Button {
                                            toggleRead(item.id)
                                        } label: {
                                            Label(
                                                item.read ? "未読" : "既読",
                                                systemImage: item.read ? "envelope.badge" : "checkmark.circle"
                                            )
                                        }
                                        .tint(.blue)
                                    }
                                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                        Button {
                                            toggleFavorite(item.id)
                                        } label: {
                                            Label(
                                                item.favorite ? "解除" : "お気に入り",
                                                systemImage: item.favorite ? "star.slash" : "star.fill"
                                            )
                                        }
                                        .tint(.orange)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("ホーム")
            .searchable(text: $searchText, prompt: "タイトル・タグを検索")
            .refreshable {
                HapticEngine.shared.impactMedium(enabled: preferences.hapticsEnabled)
                try? await Task.sleep(for: .milliseconds(250))
            }
            .onChange(of: filter) { _, _ in
                HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
            }
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .all: return "アイテムはまだありません"
        case .unread: return "未読のアイテムはありません"
        case .favorites: return "お気に入りのアイテムはありません"
        }
    }

    private func markRead(_ id: String) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        if !items[index].read {
            items[index].read = true
        }
        HapticEngine.shared.impactLight(enabled: preferences.hapticsEnabled)
    }

    private func toggleRead(_ id: String) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        items[index].read.toggle()
        HapticEngine.shared.impactMedium(enabled: preferences.hapticsEnabled)
    }

    private func toggleFavorite(_ id: String) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        items[index].favorite.toggle()
        HapticEngine.shared.impactLight(enabled: preferences.hapticsEnabled)
    }
}

private struct ItemRowCard: View {
    let item: ItemSummary
    let visibleTags: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if !item.read {
                    Circle()
                        .fill(Color.accentColor)
                        .frame(width: 8, height: 8)
                        .accessibilityLabel("未読")
                }
                Text(item.displayTitle)
                    .font(.headline)
                    .foregroundStyle(item.isAwaitingFirstSummary ? .secondary : .primary)
                    .lineLimit(2)
            }

            if let hook = item.hook, !hook.isEmpty {
                HStack(alignment: .top, spacing: 4) {
                    Text("→")
                        .foregroundStyle(Color.accentColor)
                    Text(hook)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                .font(.subheadline)
            }

            HStack(spacing: 6) {
                Text(item.kind.badgeLabel)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.14), in: Capsule())

                Text(item.sourceSubtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if item.favorite {
                    Image(systemName: "star.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .accessibilityLabel("お気に入り")
                }

                if item.isAwaitingFirstSummary {
                    Text("要約待ち")
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.orange.opacity(0.16), in: Capsule())
                        .foregroundStyle(.orange)
                }

                if item.hasUnreadAddenda {
                    Text("追記あり")
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.15), in: Capsule())
                        .foregroundStyle(Color.accentColor)
                }

                Spacer(minLength: 4)

                ForEach(visibleTags, id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 4)
    }
}

struct DemoListsView: View {
    @Bindable var preferences: AppPreferences

    var body: some View {
        NavigationStack {
            List(DemoFixtures.sampleLists) { list in
                HStack(spacing: 12) {
                    Text(list.icon)
                        .font(.title2)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(list.name)
                            .font(.headline)
                        Text(list.description)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    Spacer()
                    Text("\(list.count)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
            .navigationTitle("リスト")
        }
    }
}

struct DemoTagsView: View {
    @Bindable var preferences: AppPreferences

    var body: some View {
        NavigationStack {
            List(DemoFixtures.sampleTags) { tag in
                HStack {
                    Text("#\(tag.name)")
                    Spacer()
                    Text("\(tag.count)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("タグ")
        }
    }
}
