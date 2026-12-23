import LinkshelfCore
import SwiftUI

@MainActor
struct TagSuggestionsSheetView: View {
    let session: SessionStore
    let suggestions: TagSuggestionsResponse
    @Environment(\.dismiss) private var dismiss
    @State private var excludedMerges = Set<Int>()
    @State private var excludedRenames = Set<Int>()
    @State private var action = SheetAction()
    @State private var notice: String?

    private var request: TagApplyRequest {
        let merges = suggestions.merges.enumerated().compactMap { index, merge -> TagMergeApply? in
            guard !excludedMerges.contains(index) else { return nil }
            return TagMergeApply(targetName: merge.target.name, sourceIDs: merge.sources.map(\.id))
        }
        let renames = suggestions.renames.enumerated().compactMap { index, rename -> TagRenameApply? in
            guard !excludedRenames.contains(index) else { return nil }
            return TagRenameApply(tagID: rename.from.id, name: rename.to)
        }
        return TagApplyRequest(merges: merges, renames: renames)
    }

    var body: some View {
        NavigationStack {
            List {
                if let notice {
                    Text(notice)
                } else if suggestions.merges.isEmpty && suggestions.renames.isEmpty {
                    Text("まとめられるタグは見つかりませんでした。")
                } else {
                    Text("適用する候補を選んでください。統合すると元に戻せません。")
                    ForEach(suggestions.merges.indices, id: \.self) { index in
                        let merge = suggestions.merges[index]
                        let sources = merge.sources.map { "\($0.name)（\($0.count) 件）" }.joined(separator: "、")
                        candidate("\(sources) → \(merge.target.name)（\(merge.target.count) 件）", index, $excludedMerges)
                    }
                    ForEach(suggestions.renames.indices, id: \.self) { index in
                        let rename = suggestions.renames[index]
                        candidate("\(rename.from.name)（\(rename.from.count) 件） → \(rename.to)", index, $excludedRenames)
                    }
                    Button("選んだものを適用") {
                        action.run(session) {
                            let result = try await session.applyTagSuggestions(request)
                            HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
                            if result.skipped > 0 {
                                notice = "タグが変更されていたため、\(result.skipped) 件の候補は適用しませんでした。もう一度「似たタグをまとめる」から候補を作り直してください。"
                            } else { dismiss() }
                        }
                    }.disabled(request.merges.isEmpty && request.renames.isEmpty)
                    if let failure = action.failure { Text(failure).foregroundStyle(.red) }
                }
            }
            .navigationTitle("タグの統合候補")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("閉じる") { dismiss() } }
            .disabled(action.busy)
        }
        .interactiveDismissDisabled(action.busy)
    }

    private func candidate(_ title: String, _ index: Int, _ excluded: Binding<Set<Int>>) -> some View {
        let selected = !excluded.wrappedValue.contains(index)
        return Button {
            if selected { excluded.wrappedValue.insert(index) } else { excluded.wrappedValue.remove(index) }
        } label: {
            Label(title, systemImage: selected ? "checkmark.square.fill" : "square")
        }.accessibilityValue(selected ? "選択中" : "未選択")
    }
}
