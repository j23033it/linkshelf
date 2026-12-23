import LinkshelfCore
import SwiftUI

@MainActor
struct AIAdvancedSettingsView: View {
    @Bindable var session: SessionStore
    @State private var primaryModel: String
    @State private var fallback: AIProvider?
    @State private var fallbackModel: String
    @State private var daily: String
    @State private var hour: String
    @State private var day: String
    @State private var modelFeedback = AIFeedback()
    @State private var limitsFeedback = AIFeedback()
    @State private var fallbackFeedback = AIFeedback()

    init(session: SessionStore, settings: AISettingsResponse) {
        self.session = session
        _primaryModel = State(initialValue: settings.aiModel ?? "")
        _fallback = State(initialValue: settings.aiFallbackProvider)
        _fallbackModel = State(initialValue: settings.aiFallbackModel ?? "")
        _daily = State(initialValue: String(settings.dailyLimit))
        _hour = State(initialValue: String(settings.costLimit1h))
        _day = State(initialValue: String(settings.costLimit24h))
    }

    var body: some View {
        Form {
            if let settings = session.aiSettings {
                if let provider = settings.aiProvider {
                    Section("優先モデル · \(provider.displayName)") {
                        modelField($primaryModel)
                        Button("モデルを保存") {
                            modelFeedback.run(session) {
                                try await session.savePrimaryServiceAndKey(provider: provider, model: primaryModel, apiKey: "")
                                return "優先モデルを保存しました。"
                            }
                        }.disabled(primaryModel == settings.aiModel)
                        modelFeedback.banner
                    }
                    if settings.aiModel == primaryModel {
                        PriceEditor(session: session, provider: provider, model: primaryModel, settings: settings)
                            .id(primaryModel)
                    }
                }
                fallbackSections(settings)
                Section("使いすぎ防止") {
                    numberField("1日の処理件数", $daily, integer: true)
                    numberField("直近1時間（USD）", $hour)
                    numberField("直近24時間（USD）", $day)
                    Button("上限を保存") {
                        limitsFeedback.run(session) {
                            guard let count = Int(daily), let h = Double(hour), let d = Double(day) else {
                                throw LinkshelfAPIError.serverError(status: 400, code: "invalid_ai_settings")
                            }
                            try await session.updateLimits(daily: count, hour: h, day: d)
                            return "上限を保存しました。"
                        }
                    }
                    limitsFeedback.banner
                }
                if let usage = session.usageStatus {
                    if let h = usage.hour { window("直近1時間", h, settings.costLimit1h) }
                    if let d = usage.day { window("直近24時間", d, settings.costLimit24h) }
                    Section("使用量の診断") {
                        forEachRate(usage.googleRate)
                        paths(usage.unknownUsagePaths)
                    }
                }
                Section("最後の接続確認") {
                    if let result = session.lastAITest {
                        LabeledContent("結果", value: result.ok ? "成功" : "失敗")
                        LabeledContent("HTTP", value: result.httpStatus.map { String($0) } ?? "応答なし")
                        LabeledContent("理由", value: result.reason)
                        LabeledContent("所要時間", value: "\(result.durationMs) ms")
                        paths(result.unknownUsagePaths)
                    } else { Text("まだ実行していません。").foregroundStyle(.secondary) }
                }
            }
        }
        .navigationTitle("詳細設定")
        .disabled(session.aiBusy)
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private func fallbackSections(_ settings: AISettingsResponse) -> some View {
        Section("予備のサービス") {
            Text("優先サービスが混雑したとき、その記事だけ予備で要約します。Gemini 無料枠の上限到達時や待機中は、画像のない記事だけを予備に回し、画像付きの X 投稿は Gemini が空くまで待ちます。")
                .font(.footnote).foregroundStyle(.secondary)
            Picker("サービス", selection: $fallback) {
                Text("なし").tag(nil as AIProvider?)
                ForEach(AIProvider.allCases, id: \.self) { p in Text(p.displayName).tag(Optional(p)) }
            }.onChange(of: fallback) { _, new in
                fallbackModel = new == settings.aiFallbackProvider ? settings.aiFallbackModel ?? "" : new?.defaultModel ?? ""
            }
            if fallback != nil {
                modelField($fallbackModel)
            } else if settings.aiFallbackProvider != nil {
                Button("予備サービスと登録キーを削除", role: .destructive) { confirmRemoval = true }
                    .confirmationDialog("予備サービスと登録キーを削除しますか？", isPresented: $confirmRemoval, titleVisibility: .visible) {
                        Button("削除", role: .destructive) {
                            fallbackFeedback.run(session) {
                                try await session.saveFallbackSettings(provider: nil, model: "", apiKey: "")
                                return "予備サービスを解除しました。"
                            }
                        }
                    }
            }
            fallbackFeedback.banner
        }
        if let fallback {
            AIKeySection(session: session, settings: settings, slot: .fallback, provider: fallback, model: fallbackModel)
                .id(fallback)
            if fallback == settings.aiFallbackProvider && fallbackModel == settings.aiFallbackModel {
                PriceEditor(session: session, provider: fallback, model: fallbackModel, settings: settings)
                    .id(fallback.rawValue + fallbackModel)
            }
        }
    }

    @State private var confirmRemoval = false

    private func modelField(_ binding: Binding<String>) -> some View {
        TextField("モデル名", text: binding).textInputAutocapitalization(.never).autocorrectionDisabled()
    }

    private func paths(_ values: [String]) -> some View {
        LabeledContent("未確認の使用量項目", value: values.isEmpty ? "なし" : values.joined(separator: ", "))
    }

    private func forEachRate(_ entries: [GoogleRateEntry]) -> some View {
        ForEach(entries, id: \.model) { rate in
            LabeledContent("\(rate.model) 入力 / 分", value: "\(rate.minuteInputTokens) / \(rate.limits.map { String($0.tpm) } ?? "不明")")
        }
    }

    private func window(_ title: String, _ usage: AIWindowUsage, _ limit: Double) -> some View {
        Section(title) {
            LabeledContent("推定費用", value: String(format: "$%.4f / $%.2f", usage.estimatedCost, limit))
            ProgressView(value: limit > 0 ? min(usage.estimatedCost / limit, 1) : 1)
            LabeledContent("呼び出し回数", value: "\(usage.calls)")
            LabeledContent("予備での処理", value: "\(usage.fallbackOperations)")
            LabeledContent("入力トークン", value: "\(usage.inputTokens)")
            LabeledContent("キャッシュ入力", value: "\(usage.cachedInputTokens)")
            LabeledContent("キャッシュ書き込み", value: "\(usage.cacheWriteTokens)")
            LabeledContent("出力トークン", value: "\(usage.outputTokens)")
            LabeledContent("不明なトークン", value: "\(usage.unknownTokens)")
        }
    }
}

private func numberField(_ label: String, _ value: Binding<String>, integer: Bool = false) -> some View {
    LabeledContent(label) {
        TextField("数値", text: value)
            .keyboardType(integer ? .numberPad : .decimalPad)
            .multilineTextAlignment(.trailing)
            .accessibilityLabel(label)
    }
}

@MainActor
private struct PriceEditor: View {
    @Bindable var session: SessionStore
    let provider: AIProvider
    let model: String
    let settings: AISettingsResponse
    @State private var values = ["", "", "", ""]
    @State private var feedback = AIFeedback()
    private let labels = ["入力", "キャッシュ入力", "キャッシュ書き込み", "出力"]

    private var price: AIModelPrice? {
        let numbers = values.compactMap { Double($0) }
        guard numbers.count == 4 else { return nil }
        return .init(inputPerMtok: numbers[0], cachedInputPerMtok: numbers[1],
                     cacheWritePerMtok: numbers[2], outputPerMtok: numbers[3])
    }

    var body: some View {
        Section("\(provider.displayName) 単価（USD / 100万トークン）") {
            DisclosureGroup("単価を変更") {
                if provider == .google {
                    Text("単価を保存すると、このモデルは無料枠扱いから外れます。").foregroundStyle(.orange)
                }
                ForEach(labels.indices, id: \.self) { i in numberField(labels[i], $values[i]) }
                Text("各単価は 0.001〜1,000,000、キャッシュ入力は 0〜入力単価の範囲です。").font(.caption)
                Button("単価を保存") {
                    guard let price, price.isValid else { return }
                    feedback.run(session) {
                        try await session.updateModelPrice(provider: provider, model: model, price: price)
                        return "単価を保存しました。"
                    }
                }.disabled(price?.isValid != true)
                feedback.banner
            }
        }
        .onChange(of: settings.price(provider: provider, model: model), initial: true) { _, current in
            if let current {
                values = [current.inputPerMtok, current.cachedInputPerMtok, current.cacheWritePerMtok, current.outputPerMtok].map { String($0) }
            }
        }
    }
}
