# linkshelf iOS 導入・7 日自動更新セットアップ手順（Windows + SideStore）

Mac や有料の Apple Developer Program（年 99 ドル）を使わずに、iPhone へ linkshelf のネイティブアプリを導入し、7 日ごとの再署名を自動化するための手順です。

---

## 0. 事前準備（GitHub 側）

1. GitHub リポジトリ `j23033it/linkshelf` を **Public** に切り替える（macOS ビルド無料無制限＋SideStore からの直接ダウンロードに必要）。
2. Phase 0 の変更を `main` に push すると、GitHub Actions の **`iOS Build & Test`** が自動で走る。
3. 完了すると、以下が生成される。
   - **GitHub Actions Artifact**：`ios-screenshots`（ライト／ダークのシミュレーター画面キャプチャ）
   - **GitHub Release (`ios-latest`)**：署名なし `.ipa` と **`source.json`**

SideStore に登録するカスタムソース URL（固定）：
```text
https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json
```

---

## 1. 初回のみ：Windows PC で SideStore を iPhone に入れる

> 2 回目以降の更新・7 日ごとの再署名は PC 不要で iPhone 単体で完結します。

1. Windows に **iTunes** および **iCloud**（Microsoft Store 版ではなく Apple 公式の通常インストーラー版）をインストールする。
2. Windows に **AltServer（Windows 版）** と **SideStore の `.ipa`**、ペアリング用ツール（`JitterbugPair` 等、SideStore 公式ドキュメントの手順に従う）を用意する。
3. iPhone を USB ケーブルで Windows に接続し、iPhone の「設定 > プライバシーとセキュリティ > デベロッパモード」を ON にする。
4. AltServer から SideStore を iPhone にインストールし、ペアリングファイル（`.mobiledevicepairing`）を作成して iPhone の「ファイル」アプリへ転送する。
5. iPhone にローカル VPN アプリ（SideStore 公式推奨の **`StosVPN`** または **`LocalDevVPN`**）を App Store からインストールする。
6. ローカル VPN を ON にした状態で SideStore を起動し、ペアリングファイルを選択 → Apple ID でサインイン → SideStore 自身の初回リフレッシュを実行する。

---

## 2. linkshelf アプリのインストール（以降は 1 タップ更新）

1. ローカル VPN が ON の状態で **SideStore** を開く。
2. 下部タブの **Sources** → 右上の **`+`** をタップし、以下の URL を追加する。
   ```text
   https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json
   ```
3. 追加された **linkshelf** ソースを開き、**linkshelf** をインストールする。
4. 初回起動時は「設定 > 一般 > VPN とデバイス管理」から自分の Apple ID のデベロッパアプリを「信頼」する。

### テストプレイ時の更新方法
- コードを修正して `main` に push（または Actions の `iOS Build & Test` を手動実行）すると数分で新しいビルドが `ios-latest` に反映される。
- iPhone でローカル VPN を ON にして SideStore を開き、**My Apps → 更新（Update）** をタップするだけで最新版に入れ替わる。

---

## 3. 7 日ごとの再署名を自動化する（iOS オートメーション）

無料 Apple ID の署名は 7 日間で期限切れになります。余裕を持って **3 日〜4 日おき** に自動更新されるよう設定します。

### 3.1 リフレッシュ用ショートカットの作成
iPhone の **ショートカット** アプリを開き、新規ショートカット「SideStore 自動更新」を作成する。

1. **VPN を設定**：対象に `StosVPN`（または `LocalDevVPN`）を選び、「接続」にする。
2. **待機**：`5 秒` 待つ（VPN 接続の安定待ち）。
3. **Refresh All Apps**（SideStore のアクション）を追加する。
4. **待機**：`5 秒` 待つ。
5. **VPN を設定**：対象に同じローカル VPN を選び、「接続解除」にする。

> まず手動で 1 回実行し、Wi-Fi 接続中に SideStore の残り日数が `7 days` に戻ることを確認する。タイムアウトする場合は待機時間を 15〜30 秒に伸ばす。

### 3.2 オートメーションの登録
ショートカットアプリの **オートメーション** タブ → **`+`** から作成する。

- **トリガー**：`時刻`（例：毎週 **月曜・木曜の午前 3:00** など自宅 Wi-Fi に繋がっている時間帯）
- **実行設定**：**「すぐに実行」** を ON、「実行時に通知」はお好みで OFF
- **アクション**：「ショートカットを実行」→「SideStore 自動更新」

※「設定 > 一般 > アプリのバックグラウンド更新」を ON にしておくと安定します。

---

## 4. Phase 0 アプリでの確認ポイント

インストールできたら、実機で以下を確認してください。

1. **ホーム画面**：デモ記事（日付見出し・未読ドット・ひとこと・タグ最大 2 個・スワイプで既読/お気に入り切替）が滑らかに動くか。
2. **設定画面 → 触覚フィードバック**：6 種類の振動ボタン（選択 / 軽タップ / スワイプ / 完了 / 注意 / エラー）をタップし、iPhone の振動の感触を確認。
3. **開発メニュー解放**：「バージョン」を 5 回タップすると、デモデータモード・開発用サーバー URL 切替のメニューが表示される。
