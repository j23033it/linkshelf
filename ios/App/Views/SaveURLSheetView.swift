import LinkshelfCore
import Observation
import SwiftUI
import UIKit

@MainActor
@Observable
final class SheetAction {
    var busy = false
    var failure: String?

    func run(_ session: SessionStore, operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        failure = nil
        Task {
            defer { busy = false }
            do { try await operation() }
            catch {
                failure = (error as? LinkshelfAPIError)?.localizedMessage ?? "操作に失敗しました。もう一度お試しください。"
                HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
            }
        }
    }
}

@MainActor
struct SaveURLSheetView: View {
    let session: SessionStore
    let autoSave: Bool
    let openExisting: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var url: String
    @State private var duplicateID: String?
    @State private var action = SheetAction()
    @State private var didAutoSubmit = false

    init(
        session: SessionStore,
        initialURL: String = "",
        autoSave: Bool = false,
        openExisting: @escaping (String) -> Void
    ) {
        self.session = session
        self.autoSave = autoSave
        self.openExisting = openExisting
        self._url = State(initialValue: initialURL)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://…", text: $url)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("save-url-input")
                        .onChange(of: url) { duplicateID = nil }
                    Button("ペースト", systemImage: "doc.on.clipboard") {
                        if let value = UIPasteboard.general.string { url = value }
                    }
                } footer: { Text("保存後に本文を取得し、AI が要約・分類します。") }
                if let duplicateID {
                    Text("保存済みです。")
                    Button("保存済みのアイテムを開く") {
                        openExisting(duplicateID)
                        dismiss()
                    }
                }
                if let failure = action.failure { Text(failure).foregroundStyle(.red) }
                if action.busy { ProgressView() }
            }
            .navigationTitle("URL を保存")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        submitSave()
                    }.disabled(url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || duplicateID != nil)
                }
            }
            .disabled(action.busy)
            .task {
                guard autoSave,
                      !didAutoSubmit,
                      !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return
                }
                didAutoSubmit = true
                submitSave()
            }
        }
        .interactiveDismissDisabled(action.busy)
    }

    private func submitSave() {
        action.run(session) {
            let result = try await session.saveURL(url.trimmingCharacters(in: .whitespacesAndNewlines))
            if result.duplicate {
                duplicateID = result.id
                HapticEngine.shared.warning(enabled: session.preferences.hapticsEnabled)
            } else {
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
                dismiss()
            }
        }
    }
}
