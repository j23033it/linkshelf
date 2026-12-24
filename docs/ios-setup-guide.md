# linkshelf iOS 導入・7 日自動更新セットアップ手順（Windows + SideStore）

Mac や有料の Apple Developer Program（年 99 ドル）を使わずに、iPhone へ linkshelf のネイティブアプリを導入し、7 日ごとの再署名を自動化するための手順です。

---

## 0. 配布 URL（固定）

- **SideStore カスタムソース URL**（常に最新ビルドが配信されます）：
  ```text
  https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json
  ```
- **SideStore 公式 WireGuard 設定ファイル（`SideStore.conf`）**：
  ```text
  https://raw.githubusercontent.com/SideStore/SideStore/develop/SideStore.conf
  ```

---

## 1. Windows PC 側の準備（初回のみ）

必要なツールは 2 つだけです（2 回目以降の更新・7 日ごとの再署名は PC 不要になります）。

1. **デスクトップ版 iTunes ＋ Apple Devices（Apple デバイス）**（USB 接続用の Apple Mobile Device ドライバおよび `usbmuxd` 通信に必要）
2. **iloader**（`nab138/iloader` — SideStore のインストールとペアリングファイルの導入を 1 本で行える SideStore 公式推奨ツール）

---

## 2. iPhone 側の初回セットアップ（USB 接続・初回のみ）

> **補足**：`LocalDevVPN` と `StosVPN` は 2026 年 12 月に App Store から削除されたため、公式の無料アプリ **`WireGuard`** ＋ `SideStore.conf` を使います。

1. **iPhone に `WireGuard` を入れて `SideStore.conf` を読み込む**
   - App Store から公式の **`WireGuard`**（無料）をインストールする。
   - iPhone の Safari で以下を開き、「ファイル」アプリに `SideStore.conf` を保存する。
     `https://raw.githubusercontent.com/SideStore/SideStore/develop/SideStore.conf`
   - **WireGuard** アプリを開く → 右上の **`+`** → **「ファイルまたはアーカイブから作成」** → 保存した `SideStore.conf` を選び、VPN 構成の追加を許可する。
2. **iloader で SideStore をインストールする（デベロッパモードより先！）**
   - iPhone を USB ケーブルで Windows PC に接続し、ロック解除して「このコンピュータを信頼」→ パスコード入力。
   - Windows で **iloader** を起動し、Apple Account（通常の無料 Apple ID で OK）でサインインする。
   - 接続中の iPhone を選び、**Install SideStore** を実行する（ペアリングファイルも自動で配置されます）。
3. **デベロッパモードを ON にする（SideStore を入れた後に出現する）**
   - SideStore が入ると、iPhone の「設定 > プライバシーとセキュリティ」の一番下に **「デベロッパモード」** が出現します（表示されない場合は設定アプリを一度閉じて開き直すか、iloader 側のボタンから有効化）。
   - **デベロッパモード** を ON にして iPhone を再起動する。
4. **デベロッパアプリを信頼し、SideStore で EMProxy を有効化する**
   - iPhone の「設定 > 一般 > VPN とデバイス管理」で自分の Apple Account を選び「信頼」をタップ。
   - **SideStore** を開き、**Settings > User Customizations** で **EMProxy (WireGuard) Server** を ON にして SideStore を再起動する（項目がある場合）。
   - Wi-Fi に接続した状態で **WireGuard** の `SideStore` トンネルを ON にする。
   - **SideStore** を開き、同じ Apple Account でサインイン → **My Apps** で SideStore 自身を 1 回リフレッシュ（`7 days` になれば成功）。

---

## 3. linkshelf アプリのインストール（以降は PC 不要・1 タップ更新）

1. Wi-Fi 接続中かつ **WireGuard（`SideStore`）が ON** の状態で **SideStore** を開く。
2. 下部タブの **Sources** → 右上の **`+`** をタップし、以下の URL を登録する。
   ```text
   https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json
   ```
3. 追加された **linkshelf** ソースを開き、**linkshelf** をインストールする。
4. linkshelf を起動し、「パスキーでログイン」から Face ID でログインする。

### 新しいビルドへのアップデート方法
- `main` に push すると数分で `ios-latest` に最新版が配信されます。
- iPhone で WireGuard（`SideStore`）を ON にして SideStore を開き、**My Apps → 更新（Update）** を 1 タップするだけで入れ替わります。

---

## 4. 7 日ごとの再署名を自動化する（iOS オートメーション・Tailscale 併用対応）

無料 Apple ID の署名は 7 日間で期限切れになります。余裕を持って **3〜4 日おき** に自動更新されるよう設定します。

### 4.1 リフレッシュ用ショートカットの作成
iPhone の **ショートカット** アプリを開き、新規ショートカット「SideStore 自動更新」を作成する。

1. **VPN を設定**：対象に **WireGuard（`SideStore`）** を選び、「接続」にする（Tailscale は自動で一時切断）。
2. **待機**：`5 秒` 待つ（VPN 接続の安定待ち）。
3. **Refresh All Apps**（SideStore のアクション）を追加する。
4. **待機**：`5 秒` 待つ。
5. **VPN を設定**：普段 Tailscale を使う場合は **Tailscale に「接続」**（使わない場合は `SideStore` を「接続解除」）。

> まず手動で 1 回実行し、Wi-Fi 接続中に SideStore の残り日数が `7 days` に戻ることを確認する。タイムアウトする場合は待機時間を 15〜30 秒に伸ばす。

### 4.2 オートメーションの登録
ショートカットアプリの **オートメーション** タブ → **`+`** から作成する。

- **トリガー**：`時刻`（例：毎週 **月曜・木曜の午前 3:00** など自宅 Wi-Fi に繋がっている時間帯）
- **実行設定**：**「すぐに実行」** を ON、「実行時に通知」はお好みで OFF
- **アクション**：「ショートカットを実行」→「SideStore 自動更新」

※「設定 > 一般 > アプリのバックグラウンド更新」を ON にしておくと安定します。
