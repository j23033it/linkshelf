import LinkshelfCore
import Observation
import SwiftUI
import UIKit

extension SessionStore {
    var aiStatusLabel: String {
        if usageStatus?.aiPaused ?? aiSettings?.aiPaused ?? false { return "一時停止中" }
        if aiSettings?.aiApiKeyLast4 == nil { return "API キー未設定" }
        if usageStatus?.dailyLimitReached == true { return "本日の上限に到達" }
        return "稼働中"
    }
}

@MainActor
struct AISettingsView: View {
    @Bindable var session: SessionStore
    @State private var selection: AIProvider?
    @State private var confirmResume = false
    @State private var loadFailed = false
    @State private var feedback = AIFeedback()

    var body: some View {
        Form {
            if let settings = session.aiSettings {
                let provider = selection ?? settings.aiProvider ?? .google
                let model = provider == settings.aiProvider ? settings.aiModel ?? provider.defaultModel : provider.defaultModel
                Section {
                    let running = session.aiStatusLabel == "稼働中"
                    Label(session.aiStatusLabel, systemImage: running ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                        .font(.headline).foregroundStyle(running ? Color.green : .orange)
                    if session.usageStatus?.aiPaused ?? settings.aiPaused {
                        Text(ErrorStrings.japaneseAIError(session.usageStatus?.pauseReason ?? settings.pauseReason))
                        Button("再開する") { confirmResume = true }
                            .confirmationDialog("待機中の処理を再開すると API 料金が発生する場合があります。", isPresented: $confirmResume, titleVisibility: .visible) {
                                Button("再開する") {
                                    feedback.run(session) {
                                        try await session.resumeAI()
                                        return "AI 処理を再開しました。"
                                    }
                                }
                            }
                    }
                    feedback.banner
                    if let usage = session.usageStatus { meters(settings, usage) }
                }
                Section("優先するサービス") {
                    ForEach(AIProvider.allCases, id: \.self) { option in
                        Button {
                            selection = option
                            HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: option.symbol).font(.title2).frame(width: 30)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(option.displayName).font(.headline).foregroundStyle(.primary)
                                    Text(option.tagline).font(.caption)
                                        .foregroundStyle(option.isRecommended ? Color.green : .secondary)
                                }
                                Spacer()
                                Image(systemName: provider == option ? "checkmark.circle.fill" : "circle")
                            }
                            .padding(12)
                            .background(Color.accentColor.opacity(provider == option ? 0.1 : 0.025),
                                        in: RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).stroke(provider == option ? Color.accentColor : .clear))
                        }
                        .listRowSeparator(.hidden)
                        .accessibilityAddTraits(provider == option ? .isSelected : [])
                    }
                }
                AIKeySection(session: session, settings: settings, slot: .primary, provider: provider, model: model)
                    .id(provider)
                NavigationLink("詳細設定（予備サービス・モデル・上限・診断）") {
                    AIAdvancedSettingsView(session: session, settings: settings)
                }
                .disabled(settings.aiProvider != nil && provider != settings.aiProvider)
            } else if !loadFailed {
                ProgressView()
            }
            if loadFailed {
                Button("設定を取得できませんでした。再読み込み") { Task { await refresh() } }
            }
        }
        .disabled(session.aiBusy)
        .navigationTitle("AI の設定")
        .navigationBarTitleDisplayMode(.inline)
        .task { if session.aiSettings == nil || session.usageStatus == nil { await refresh() } }
        .refreshable { await refresh() }
    }

    private func refresh() async {
        do { try await session.loadAISettings(); loadFailed = false }
        catch { loadFailed = true }
    }

    @ViewBuilder private func meters(_ settings: AISettingsResponse, _ usage: AIUsageStatus) -> some View {
        meter("今日の処理件数", usage.today, usage.dailyLimit)
        if settings.aiProvider == .google, let model = settings.aiModel,
           settings.price(provider: .google, model: model)?.accounting == "google_free_tier" {
            if let rate = usage.googleRate.first(where: { $0.model == model }) {
                meter("1分間の利用枠", rate.minuteRequests, rate.limits?.rpm)
                meter("今日の利用回数", rate.dayRequests, rate.limits?.rpd)
            } else {
                Text("無料枠の使用量を取得できません。").font(.caption)
            }
        } else if let day = usage.day {
            VStack {
                LabeledContent("24時間の推定費用", value: String(format: "$%.4f / $%.2f", day.estimatedCost, settings.costLimit24h))
                ProgressView(value: settings.costLimit24h > 0 ? min(day.estimatedCost / settings.costLimit24h, 1) : 1)
            }.font(.subheadline)
        }
    }

    private func meter(_ title: String, _ value: Int, _ limit: Int?) -> some View {
        VStack {
            LabeledContent(title, value: "\(value) / \(limit.map { String($0) } ?? "上限不明")")
            if let limit { ProgressView(value: limit > 0 ? min(Double(value) / Double(limit), 1) : 1) }
        }.font(.subheadline).monospacedDigit()
    }
}

private extension AIProvider {
    var symbol: String {
        switch self {
        case .google: "sparkles"
        case .openai: "brain"
        case .deepseek: "water.waves"
        case .engy: "bolt.fill"
        }
    }
}

@Observable
final class AIFeedback {
    private var message = ""
    private var failed = false

    @ViewBuilder var banner: some View {
        if !message.isEmpty {
            Label(message, systemImage: failed ? "exclamationmark.triangle" : "checkmark.circle")
                .foregroundStyle(failed ? Color.orange : .green).font(.subheadline)
        }
    }

    @MainActor func run(_ session: SessionStore, operation: @escaping @MainActor () async throws -> String) {
        guard !session.aiBusy else { return }
        session.aiBusy = true
        message = ""
        Task {
            defer { session.aiBusy = false }
            do {
                message = try await operation()
                failed = false
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            } catch {
                failed = true
                message = (error as? LinkshelfAPIError)?.localizedMessage ?? error.localizedDescription
                HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
            }
        }
    }
}

@MainActor
struct AIKeySection: View {
    @Bindable var session: SessionStore
    let settings: AISettingsResponse
    let slot: AIServiceSlot
    let provider: AIProvider
    let model: String
    @State private var key = ""
    @State private var confirmTest = false
    @State private var confirmDelete = false
    @State private var feedback = AIFeedback()

    private var primary: Bool { slot == .primary }
    private var switched: Bool { provider != (primary ? settings.aiProvider : settings.aiFallbackProvider) }
    private var changed: Bool { switched || model != (primary ? settings.aiModel : settings.aiFallbackModel) }
    private var suffix: String? { primary ? settings.aiApiKeyLast4 : settings.aiFallbackApiKeyLast4 }
    private var free: Bool { provider == .google && settings.price(provider: provider, model: model)?.accounting == "google_free_tier" }

    var body: some View {
        Section(primary ? "API キー" : "予備の API キー") {
            if let suffix, !switched {
                Label("登録済み · 末尾 ••••\(suffix)", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            } else {
                Text("未登録").foregroundStyle(.secondary)
                if suffix != nil { Text("サービスを変更して保存すると、変更前のキーは削除されます。").foregroundStyle(.orange) }
            }
            HStack {
                SecureField("API キーを入力", text: $key)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().privacySensitive()
                Button("貼り付け") { if let text = UIPasteboard.general.string { key = text } }
                    .buttonStyle(.borderless)
            }
            DisclosureGroup("API キーの取得方法") {
                Text("管理画面にログインし、API キーを作成します。表示されたキーをコピーして上の欄に貼り付けてください。保存後は末尾4文字のみ表示します。")
                Link("\(provider.displayName) の管理画面を開く", destination: provider.keyGuideURL)
            }.font(.subheadline)
            Button(key.isEmpty ? "サービス設定を保存" : "設定とキーを保存") {
                feedback.run(session) {
                    if primary {
                        try await session.savePrimaryServiceAndKey(provider: provider, model: model, apiKey: key)
                    } else {
                        try await session.saveFallbackSettings(provider: provider, model: model, apiKey: key)
                    }
                    key = ""
                    return "保存しました。"
                }
            }
            .buttonStyle(.borderedProminent).disabled(!changed && key.isEmpty)
            feedback.banner
            Button("接続を確認") { confirmTest = true }
                .disabled(changed || suffix == nil || !key.isEmpty)
                .confirmationDialog("保存済みの \(provider.displayName) に接続しますか？", isPresented: $confirmTest, titleVisibility: .visible) {
                    Button("接続を確認") {
                        feedback.run(session) {
                            let result = try await session.testAIConnection(slot: slot)
                            guard result.ok else { throw TestFailure(reason: result.reason) }
                            return session.isDemoMode ? "デモの接続確認が完了しました。" : "接続できました。"
                        }
                    }
                } message: {
                    Text(session.isDemoMode ? "デモでは通信しません。" : free
                         ? "Google 無料枠として0円で計上します。テスト回数を消費します。"
                         : "テスト回数を消費し、API の利用料金が発生する場合があります。")
                }
            if suffix != nil && !switched {
                Button("登録済みキーを削除", role: .destructive) { confirmDelete = true }
                    .disabled(changed || !key.isEmpty)
                    .confirmationDialog("登録済みのキーを削除しますか？", isPresented: $confirmDelete, titleVisibility: .visible) {
                        Button("削除", role: .destructive) {
                            feedback.run(session) {
                                try await session.deleteAIKey(slot: slot)
                                return "キーを削除しました。"
                            }
                        }
                    }
            }
        }
    }

    private struct TestFailure: LocalizedError {
        let reason: String
        var errorDescription: String? { "接続できませんでした。" + ErrorStrings.japaneseAIError(reason) }
    }
}
