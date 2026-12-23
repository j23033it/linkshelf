import LinkshelfCore
import SwiftUI

@MainActor
struct ClassificationEditSheetView: View {
    let session: SessionStore
    let itemID: String
    let saved: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var names: String
    @State private var selected: Set<String>
    @State private var action = SheetAction()

    init(session: SessionStore, item: ItemDetail, saved: @escaping () -> Void) {
        self.session = session
        itemID = item.id
        self.saved = saved
        _names = State(initialValue: item.tags.map(\.name).joined(separator: "\n"))
        _selected = State(initialValue: Set(item.lists.map(\.id)))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextEditor(text: $names).frame(minHeight: 120).autocorrectionDisabled()
                } header: { Text("タグ") } footer: { Text("タグは 1 行に 1 個ずつ入力してください。") }
                Section("リスト") {
                    ForEach(session.lists) { list in
                        Toggle("\(list.icon) \(list.name)", isOn: Binding(
                            get: { selected.contains(list.id) },
                            set: { if $0 { selected.insert(list.id) } else { selected.remove(list.id) } }
                        ))
                    }
                }
                Text("手動で修正すると、以後の再要約でもタグとリストは変更されません。外したタグやリストも自動では戻りません。")
                    .font(.footnote).foregroundStyle(.secondary)
                if let failure = action.failure { Text(failure).foregroundStyle(.red) }
            }
            .navigationTitle("タグ・リストを修正")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        action.run(session) {
                            var seen = Set<String>()
                            let tags = names.components(separatedBy: .newlines).map {
                                $0.trimmingCharacters(in: .whitespaces)
                            }.filter { !$0.isEmpty && seen.insert($0).inserted }
                            try await session.updateClassification(itemID: itemID, tags: tags, listIDs: Array(selected))
                            HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
                            saved()
                            dismiss()
                        }
                    }
                }
            }
            .disabled(action.busy)
        }
        .interactiveDismissDisabled(action.busy)
    }
}
