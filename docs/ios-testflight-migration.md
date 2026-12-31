# linkshelf iOS：TestFlight 移行・配信手順 ＆ 旧環境片付け手順

> 作成日：2026-12-31
> 目的：Apple Developer Program の審査通過後に、linkshelf iOS アプリの配信を **SideStore + WireGuard** から **TestFlight（GitHub Actions 自動アップロード）** へ移行し、旧環境をきれいに片付けるための手順書。

---

## 0. 移行の全体像

### 移行で変わること
| 項目 | 移行前（SideStore） | 移行後（TestFlight） |
|---|---|---|
| 配信経路 | GitHub Releases (`ios-latest`) + `source.json` | GitHub Actions → App Store Connect → TestFlight |
| 署名方式 | 端末上の SideStore で 7 日ごとに再署名 | GitHub Actions (`macos-latest`) の **Cloud Signing** で自動署名（Mac・`.p12` 作成不要） |
| 7 日自動更新 | WireGuard + iOS ショートカット / オートメーション必須 | **不要**（ビルドの有効期限はアップロードから **90 日**） |
| Share Extension | 無料 Apple ID 制限により初回共有キー貼り付けが必要 | 正式な App Group（`group.xyz.0030514.linkshelf`）が有効になり、**本体ログインと自動連携** |
| アプリの更新 | WireGuard ON → SideStore で手動タップ | TestFlight の「自動アップデート」ON でほぼ自動更新 |
| 審査（App Review） | なし | **内部テスト（Internal Testing）のみなら不要**（処理完了後すぐ配信） |

### 事前に知っておく注意点
- **データは消えない**：ブックマーク・要約・タグ・リスト・AI 設定はすべて Cloudflare D1 に保存されているため、SideStore 版 linkshelf を削除して TestFlight 版へ入れ替えてもデータは失われません（TestFlight 版でパスキー再ログインするだけです）。
- **ビルドの有効期限は 90 日**：TestFlight の各ビルドはアップロード日から 90 日で期限切れになります。90 日以内に新しいビルドを 1 回アップロードすれば更新されます（開発が落ち着いた時期は、GitHub Actions の手動実行 `workflow_dispatch` または定期スケジュール実行で延長できます）。
- **費用と課金ガードレール**：
  - Apple Developer Program の年会費のみ（TestFlight 配信に追加料金はかかりません）。自動更新の設定は必要に応じて確認してください。
  - リポジトリを Public のまま維持すれば、GitHub Actions の `macos-latest` ランナーは無料のまま使えます。
  - Cloudflare Workers / D1 / AI API 側の構成は変更しないため、追加請求は発生しません。

### 役割分担（審査通過後の進め方）
| フェーズ | 主な作業 | 担当 |
|---|---|---|
| Phase 1 | Apple Developer / App Store Connect の初期登録（ブラウザ） | ユーザー |
| Phase 2 | GitHub Secrets への API キー等 4 項目の登録 | ユーザー |
| Phase 3 | `.github/workflows/ios.yml`・アプリ表記・ドキュメントの更新 | AI エージェントに依頼可 |
| Phase 4 | iPhone への TestFlight 導入・動作確認 | ユーザー |
| Phase 5 | 旧環境（iPhone・Windows・GitHub Release）の片付け | ユーザー（GitHub Release 削除は依頼可） |

---

## Phase 1：Apple Developer / App Store Connect の初回設定（Mac 不要・ブラウザのみ）

Apple Developer Program の審査が完了し、メンバーシップが有効になったらブラウザで以下を順番に行います。

### 1-1. Team ID を控える
1. [Apple Developer](https://developer.apple.com/account) にサインインする。
2. **Membership details** を開き、10 桁の **Team ID** を控える（Phase 2 で使用）。

### 1-2. App Group を登録する
1. Apple Developer の **Certificates, Identifiers & Profiles** → **Identifiers** を開く。
2. **`+`** をクリック → **App Groups** を選択 → **Continue**。
3. 以下を入力して **Continue** → **Register**。
   - **Description**：`Linkshelf Shared Container`（任意）
   - **Identifier**：`group.xyz.0030514.linkshelf`（`ios/App/Linkshelf.entitlements` と完全一致）

### 1-3. App ID（Bundle ID）を 2 つ登録する
本体アプリ用と Share Extension 用の **2 つ** を作成します（大文字・小文字を含め `ios/project.yml` と完全一致させます）。

1. **アプリ本体用**
   - **Identifiers** → **`+`** → **App IDs** → **App** を選択。
   - **Description**：`Linkshelf`
   - **Bundle ID**：Explicit を選び `xyz.0030514.linkshelf`
   - **Capabilities** で **App Groups** にチェック → **Continue** → **Register**。
   - 登録後、一覧から `xyz.0030514.linkshelf` を再度開き、**App Groups** の **Configure**（または Edit）から `group.xyz.0030514.linkshelf` にチェックを入れて **Save**。
2. **Share Extension 用**
   - **Identifiers** → **`+`** → **App IDs** → **App** を選択。
   - **Description**：`Linkshelf Share Extension`
   - **Bundle ID**：Explicit を選び `xyz.0030514.linkshelf.share`
   - **Capabilities** で **App Groups** にチェック → **Continue** → **Register**。
   - 登録後、一覧から `xyz.0030514.linkshelf.share` を再度開き、**App Groups** の **Configure** から `group.xyz.0030514.linkshelf` にチェックを入れて **Save**。

### 1-4. App Store Connect でアプリを作成する
1. [App Store Connect](https://appstoreconnect.apple.com/) を開き、**マイ App**（Apps）→ **`+`** → **新規 App**。
2. 以下を入力して **作成**。
   - **プラットフォーム**：`iOS`
   - **名前**：`linkshelf`
     - ※ 世界中の App Store 登録名と一意である必要があるため、すでに使用中と表示された場合は `linkshelf personal` など別の名前にしてください。**iPhone のホーム画面に表示される名前は `Info.plist` の `CFBundleDisplayName`（`linkshelf`）がそのまま使われるため影響ありません。**
   - **プライマリ言語**：`日本語`
   - **バンドル ID**：`xyz.0030514.linkshelf`
   - **SKU**：`xyz.0030514.linkshelf`（管理用の一意な識別子）
   - **ユーザーアクセス**：`フルアクセス`

### 1-5. App Store Connect API キー（`.p8`）を発行する
GitHub Actions の `xcodebuild` から Cloud Signing（証明書・プロファイルの自動管理）と TestFlight アップロードを行うためのキーです。

1. App Store Connect の **ユーザーとアクセス** → **統合**（Integrations）→ **App Store Connect API** → **チームキー** を開く。
   - 初回は「アクセスをリクエスト」ボタンが表示されるので承認する。
2. 画面上部に表示される **Issuer ID**（UUID 形式）を控える。
3. **`+`**（キーを生成）をクリックし、以下を設定して生成する。
   - **名前**：`linkshelf-github-actions`
   - **アクセス**：**Admin**（公式ドキュメント上、クラウド管理配布証明書とプロファイル自動管理を CLI から扱うには Admin 権限が確実）
4. 生成された行の **キー ID（Key ID）** を控え、**API キーをダウンロード**（`AuthKey_XXXXXXXXXX.p8`）をクリックして保存する。
   - **重要**：`.p8` ファイルは **1 回しかダウンロードできません**。パスワードマネージャー等に安全に保管し、リポジトリ内には絶対に置かないでください。

### 1-6. TestFlight の内部テストグループを作成する
1. App Store Connect で作成したアプリを開き、**TestFlight** タブへ移動。
2. 左メニューの **内部テスト**（Internal Testing）横の **`+`** をクリック。
3. グループ名（例：`Personal`）を入力し、**「自動配布を有効にする」** にチェックを入れて作成。
4. 作成したグループに、自分の Apple Account（App Store Connect のユーザー）をテスターとして追加する。

---

## Phase 2：GitHub Secrets の登録

GitHub の `j23033it/linkshelf` リポジトリで **Settings → Secrets and variables → Actions → Repository secrets** を開き、以下 **4 つ** を登録します。

| Secret 名 | 設定する値 |
|---|---|
| `APPLE_TEAM_ID` | Phase 1-1 で控えた 10 桁の Team ID |
| `APP_STORE_CONNECT_API_KEY_ID` | Phase 1-5 で控えた Key ID |
| `APP_STORE_CONNECT_API_ISSUER_ID` | Phase 1-5 で控えた Issuer ID（UUID） |
| `APP_STORE_CONNECT_API_KEY_BASE64` | ダウンロードした `.p8` ファイルを Base64 エンコードした文字列 |

### Windows PowerShell で `.p8` を Base64 に変換してコピーするコマンド
ファイル出力を残さず直接クリップボードへコピーできます。

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\AuthKey_XXXXXXXXXX.p8")) | Set-Clipboard
```

コピー後、そのまま GitHub の `APP_STORE_CONNECT_API_KEY_BASE64` の値欄へ貼り付けて保存してください。

> **Public リポジトリでのセキュリティ注意**
> - Secret を使用する TestFlight アップロードジョブは `push`（`main` ブランチ）および `workflow_dispatch` のみで実行し、Pull Request イベント（フォークからの PR を含む）では絶対に実行しません。
> - 秘密鍵（`.p8`）はワークフロー内で一時ディレクトリへ書き出し、`if: always()` ステップで終了時に必ず削除します。

---

## Phase 3：リポジトリ・GitHub Actions の移行（審査通過後に実施）

審査が通って Phase 1・2 が終わったら、リポジトリ側を以下の内容へ切り替えます（この作業は AI エージェントにそのまま依頼できます）。

### 3-1. 現状の事前チェック結果（すでに対応済みの項目）
移行前に確認したところ、以下の App Store Connect 要件は現行コードですでに満たされています。
- **`ITSAppUsesNonExemptEncryption`**：`ios/App/Info.plist` に `<false/>` が設定済み（アップロードごとの輸出コンプライアンス回答が不要）。
- **アプリアイコン**：`ios/App/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png` は `1024x1024`・`Format24bppRgb`（透過なし）で要件を満たしている。
- **App Group Entitlements**：`ios/App/Linkshelf.entitlements` と `ios/ShareExtension/LinkshelfShareExtension.entitlements` の両方に `group.xyz.0030514.linkshelf` が設定済み。
- **Share Extension の自動連携**：`ios/ShareExtension/ShareExtensionView.swift` はすでに App Group 共有セッション（`SharedSessionStore.load()`）を最優先で読み込む実装になっている。
- **本体・Extension のバージョン一致**：`ios/project.yml` の `base` 設定で `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` を共有しているため、`xcodebuild archive` の引数指定で両ターゲットのバージョンが揃う。

### 3-2. `.github/workflows/ios.yml` の変更方針
1. 既存の `test-and-screenshots` ジョブ（Unit Tests ＋ シミュレータースクショ撮影）はそのまま維持する。
2. 既存の `build-ipa`（署名なし IPA ＆ `ios-latest` Release ＆ `source.json` 生成）を **`deploy-testflight`** ジョブへ置き換える。
   - **実行条件**：`push`（`main`）または `workflow_dispatch`（PR では実行しない）。
   - **バージョン採番**：`MARKETING_VERSION` は `ios/version.txt`（例：`0.1.0`）、`CURRENT_PROJECT_VERSION` は `${{ github.run_number }}`（単調増加する整数）。
   - **アーカイブ**：`xcodebuild archive` を `CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO` で作成し、必要に応じて entitlements を維持（Cloud Signing で `exportArchive` 時に自動署名される挙動を初回ビルドのログで検証する）。
   - **ExportOptions.plist の生成**（ワークフロー内で動的に生成）：
     ```xml
     <?xml version="1.0" encoding="UTF-8"?>
     <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
     <plist version="1.0">
     <dict>
       <key>method</key>
       <string>app-store-connect</string>
       <key>destination</key>
       <string>upload</string>
       <key>signingStyle</key>
       <string>automatic</string>
       <key>teamID</key>
       <string>YOUR_APPLE_TEAM_ID</string>
       <key>testFlightInternalTestingOnly</key>
       <true/>
       <key>manageAppVersionAndBuildNumber</key>
       <false/>
       <key>uploadSymbols</key>
       <true/>
     </dict>
     </plist>
     ```
   - **Cloud Signing ＋ TestFlight アップロード**：
     ```bash
     xcodebuild -exportArchive \
       -archivePath build/Linkshelf.xcarchive \
       -exportPath build/export \
       -exportOptionsPlist build/ExportOptions.plist \
       -allowProvisioningUpdates \
       -authenticationKeyPath "$RUNNER_TEMP/AuthKey.p8" \
       -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID" \
       -authenticationKeyIssuerID "$APP_STORE_CONNECT_API_ISSUER_ID"
     ```
   - **後始末ステップ**：`if: always()` で `$RUNNER_TEMP/AuthKey.p8` を削除する。
   - **90 日有効期限対策（任意）**：必要であれば `on.schedule`（例：毎月 1 日に 1 回ビルド＆アップロード）を追加するか、TestFlight から期限切れ前の通知が来たタイミングで GitHub Actions の「Run workflow」を手動実行する。

> **補足：Cloud Signing で entitlements 引き継ぎ等に問題が出た場合の代替手段**
> 万一 `CODE_SIGNING_ALLOWED=NO` のアーカイブから `-exportArchive` の Cloud Signing で App Group entitlements が欠落するなどのエラーが出た場合は、以下のいずれかへ切り替えます。
> 1. `archive` 後の `.xcarchive` 内の `.appex` / `.app` に対し `codesign --force --sign - --entitlements ...` を付与してから `exportArchive` する。
> 2. Windows 上で OpenSSL を使って CSR を作成し、Apple Developer で発行した **Apple Distribution 証明書（`.p12`）** と **App Store Provisioning Profile（本体用・Extension 用の 2 つ）** を GitHub Secrets に登録して手動署名（GitHub Docs 公式手順）へ切り替える。

### 3-3. アプリ・スクリプト・ドキュメントの更新対象
- [ ] `ios/App/Views/SettingsView.swift`（191 行目）：`LabeledContent("更新配信", value: "SideStore カスタムソース")` を `"TestFlight"` へ変更
- [ ] `ios/scripts/generate_source_json.py`：SideStore 用の `source.json` 生成スクリプトを削除
- [ ] `docs/ios-setup-guide.md`：TestFlight 配信・運用ガイドへ更新（または不要部分を削除）
- [ ] `docs/ios-app-plan.md`：前提条件・配布パイプラインの記述を TestFlight 構成へ更新
- [ ] （任意）`ios/Packages/LinkshelfCore/Sources/LinkshelfCore/SharedSessionStore.swift` の `ALTAppGroups` フォールバックは残しても無害だが、不要なら後日整理可

---

## Phase 4：iPhone への TestFlight 導入 ＆ 動作確認

> **ポイント**：動作確認が完了するまでは、旧環境（SideStore 版・WireGuard 等）を先に消さなくて大丈夫です。

1. GitHub Actions の `deploy-testflight` ジョブが緑（成功）になることを確認する。
2. App Store Connect → **マイ App → linkshelf → TestFlight** を開き、アップロードされたビルドのステータスが「処理中」から「テスト準備完了」になるのを待つ（通常 5〜15 分程度）。
3. iPhone の App Store から Apple 公式の **`TestFlight`** アプリをインストールする。
4. TestFlight アプリを開き、Apple Account でサインインする（招待メールが届いている場合はメール内リンクから開く）。
5. **linkshelf** を選択し、**「インストール」** をタップする。
   - ※ SideStore 版と同じ Bundle ID と判定されて上書きエラーになる場合のみ、先に SideStore 版の linkshelf を削除してからインストールしてください（通常は SideStore 側が Bundle ID 末尾に Team ID を付けているため別アプリとしてインストールできます）。
6. TestFlight アプリ内の linkshelf 詳細画面で **「自動アップデート」を ON** にする。
7. TestFlight 版 linkshelf（アイコン名の横にオレンジ色の点 `●` が付いている方）を開き、以下を確認する。
   - [ ] 「パスキーでログイン」→ Face ID でログインでき、既存の記事一覧が表示される
   - [ ] Safari や X の共有シートから linkshelf を選んだとき、**共有キーの手入力なしで** そのまま保存できる（App Group 連携の確認）
   - [ ] スワイプアーカイブ・お気に入り・詳細画面・Haptics が正常に動作する

---

## Phase 5：旧環境の片付け手順

**Phase 4 の動作確認がすべて完了してから** 実施します。

### 5-1. iPhone 側の片付け
- [ ] **1. オートメーションを削除する**
  - 「ショートカット」アプリ → **オートメーション** タブ → SideStore 再署名用の時刻オートメーションを左スワイプして削除。
- [ ] **2. 自動更新ショートカットを削除する**
  - 「ショートカット」アプリ → **ショートカット** タブ → 「SideStore 自動更新」を長押しして削除。
  - ※ もし以前作成した「linkshelf に保存」ショートカットも Share Extension への移行で不要になった場合は、あわせて削除できます（併用したい場合は残して構いません）。
- [ ] **3. 旧 linkshelf アプリ（SideStore 版）を削除する**（まだ残っている場合）
  - **誤って TestFlight 版（名前の横にオレンジの点 `●` がある方）を消さないよう注意**し、オレンジの点が付いていない旧 linkshelf を削除する。
- [ ] **4. SideStore アプリを削除する**
  - ホーム画面で **SideStore** を長押し → 「アプリを削除」。
- [ ] **5. WireGuard と `SideStore.conf` を削除する**（他に WireGuard を使っていない場合）
  - **WireGuard** アプリ内で `SideStore` トンネルを削除する。
  - iPhone の **「設定 > 一般 > VPN とデバイス管理 > VPN」** を開き、`SideStore` の VPN 構成が残っていれば `i` →「VPN を削除」する。
    - ※ **Tailscale** などの別 VPN を使っている場合、そちらは消さないよう注意してください。
  - 他に WireGuard の用途がなければ **WireGuard** アプリ本体を削除する。
  - iPhone の **「ファイル」** アプリ（ダウンロードフォルダ等）に保存していた `SideStore.conf` を削除する。
- [ ] **6. 無料 Apple ID のプロファイル・信頼状態を確認する**
  - iPhone の **「設定 > 一般 > VPN とデバイス管理」** を開く。
  - 「デベロッパアプリ」欄に自分の無料 Apple ID が残っていれば選択して削除する（SideStore と旧 linkshelf を消していれば自動的に消えているはずです）。
- [ ] **7. デベロッパモードを OFF に戻す**
  - iPhone の **「設定 > プライバシーとセキュリティ > デベロッパモード」** を **OFF** にする（案内どおり再起動）。
  - ※ TestFlight アプリの利用にデベロッパモードは不要です。OFF に戻す方がセキュリティ上安全です。

### 5-2. Windows PC 側の片付け
- [ ] **1. `iloader` を削除する**
  - ダウンロード・配置していた `iloader` の実行ファイル／フォルダを削除する（インストーラで入れた場合は Windows「設定 > アプリ > インストールされているアプリ」からアンインストール）。
  - 不要であれば `%APPDATA%` や `%LOCALAPPDATA%` 配下の `iloader` 関連フォルダ（ペアリングキャッシュ等）も削除する。
- [ ] **2. iTunes / Apple Devices（Apple デバイス）の整理**（任意）
  - 他に iPhone のローカルバックアップや音楽同期などで使わない場合は、Windows「設定 > アプリ > インストールされているアプリ」からアンインストールする。
  - 今後も USB 接続で iPhone の管理に使う場合は残して問題ありません。

### 5-3. GitHub / linkshelf 側の片付け
- [ ] **GitHub Release `ios-latest` の削除**（外部操作のため実行前に確認）
  - GitHub の Releases ページから `ios-latest` リリースとタグを削除、または CLI で実行：
    ```powershell
    gh release delete ios-latest --cleanup-tag --yes
    ```
- [ ] **不要な `iPhone 用` ingest トークンの整理**（任意）
  - Share Extension が App Group セッション連携で動くようになり、かつ iOS ショートカットの「linkshelf に保存」も使わない場合は、linkshelf の Web 設定画面 →「連携用 API トークン」で「iPhone 用」トークンの状態を必要に応じて見直す（共有シート専用キーをもう使わない場合）。

---

## 参考にした一次情報（公式ドキュメント）
- Apple Developer Documentation：[Distributing your app for beta testing and releases](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases)
- App Store Connect Help：[Add internal testers（TestFlight 内部テスト・ビルド有効期限 90 日）](https://help.apple.com/app-store-connect/#/dev324317f20)
- GitHub Docs：[Installing an Apple certificate on macOS runners for Xcode development](https://docs.github.com/en/actions/use-cases-and-examples/deploying/installing-an-apple-certificate-on-macos-runners-for-xcode-development)
