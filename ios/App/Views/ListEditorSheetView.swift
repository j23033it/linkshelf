import LinkshelfCore
import SwiftUI

@MainActor
struct ListEditorSheetView: View {
    let session: SessionStore
    let list: ListSummary?
    let deleted: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var icon: String
    @State private var notes: String
    @State private var confirmDelete = false
    @State private var confirmItems = false
    @State private var expectedCount = 0
    @State private var action = SheetAction()

    init(session: SessionStore, list: ListSummary? = nil, deleted: @escaping () -> Void = {}) {
        self.session = session
        self.list = list
        self.deleted = deleted
        _name = State(initialValue: list?.name ?? "")
        _icon = State(initialValue: list?.icon ?? "📁")
        _notes = State(initialValue: list?.description ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("名前", text: $name)
                    TextField("絵文字アイコン", text: $icon)
                    TextField("説明", text: $notes, axis: .vertical).lineLimit(3...10)
                } footer: { Text("説明をもとに、AI がアイテムをこのリストに振り分けます。") }
                if let list {
                    let count = session.lists.first { $0.id == list.id }?.count ?? 0
                    Section("\(count) 件") {
                        Button("リストを削除", role: .destructive) { confirmDelete = true }
                            .confirmationDialog("このリストを削除しますか？ 中のアイテムは残ります。",
                                                isPresented: $confirmDelete, titleVisibility: .visible) {
                                Button("リストを削除", role: .destructive) {
                                    perform {
                                        try await session.deleteList(listID: list.id)
                                        deleted()
                                    }
                                }
                            }
                        Button("リスト内のアイテムをすべて削除", role: .destructive) {
                            expectedCount = count
                            confirmItems = true
                        }
                        .disabled(count == 0)
                        .confirmationDialog("「\(list.icon) \(list.name)」の \(expectedCount) 件のアイテムを削除しますか？ 他のリストやタグからも消え、元に戻せません。リストは残ります。",
                                            isPresented: $confirmItems, titleVisibility: .visible) {
                            Button("すべて削除", role: .destructive) {
                                perform { try await session.deleteListItems(listID: list.id, expectedCount: expectedCount) }
                            }
                        }
                    }
                }
                if let failure = action.failure { Text(failure).foregroundStyle(.red) }
            }
            .navigationTitle(list == nil ? "新しいリスト" : "リストを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        perform {
                            if let list {
                                try await session.updateList(listID: list.id, name: name, icon: icon, description: notes)
                            } else {
                                try await session.createList(name: name, icon: icon, description: notes)
                            }
                        }
                    }.disabled([name, icon].contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
                }
            }
            .disabled(action.busy)
        }
        .interactiveDismissDisabled(action.busy)
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        action.run(session) {
            try await operation()
            HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            dismiss()
        }
    }
}
