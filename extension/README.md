# linkshelf Chrome 拡張

ビルド・依存パッケージのインストールは不要です。Chrome ウェブストアには公開していません。

## 導入

1. Chrome で `chrome://extensions` を開き、「デベロッパー モード」をオンにします。
2. 「パッケージ化されていない拡張機能を読み込む」を押し、この `extension` フォルダを選びます。zip の場合は先に展開し、`manifest.json` があるフォルダを選びます。
3. ツールバーの拡張機能メニューから linkshelf を固定します。
4. [本体の設定](https://linkshelf.0030514.xyz/settings)の「連携用 API トークン」→「Chrome 拡張用」→「発行」でトークンをコピーします。
5. 拡張を右クリックして「オプション」を開き、接続先「本番」のまま値だけを貼り付け、「設定を保存」を押します。再発行時もここで更新します。

トークンは端末の `chrome.storage.local` に**平文で保存**します。`storage.sync` は使いません。削除するには入力欄を空にして保存します。

## 保存

HTTP(S) ページで拡張のボタンを押すと、現在のタブを保存し、ポップアップに結果を表示します。重複時は既存のアイテムへのリンクを表示します（閲覧には本体へのログインが必要）。バッジは成功 `✓`・保存済み `=`・失敗 `!` で、4 秒後に消えます。通信中は `…` です。

`Alt+Shift+S` でも保存できます。この場合はポップアップを開かずバッジだけで結果を返します。失敗理由はアイコンにマウスを置くと読めます。変更・競合の確認は `chrome://extensions/shortcuts` を開いて行います。

`chrome://`・`file://` 等は送信しません。処理中の操作は同じ結果を待ち、リクエストを増やしません。15 秒でタイムアウトし、自動再試行はしません。通信失敗・タイムアウト時は保存済みの場合もあるため本体を確認してください。保存成功は本文取得・AI 要約の完了を意味しません。

## ローカル開発

1. リポジトリの README に従い、ローカル D1 のマイグレーションと `npm run dev` を実行します。AI の設定は空のままにします。
2. `http://localhost:5173/settings` でローカルの「Chrome 拡張用」トークンを発行します。
3. 拡張のオプションで「ローカル開発用」を選び、そのトークンを保存します。この操作で初めて localhost の任意権限を求めます。
4. 保存・再保存・誤ったトークン・未設定・対象外ページを確認します。終了時はローカル用の入力欄を空にして保存し、接続先を本番へ戻します。不要な接続権限は Chrome の拡張管理画面でも削除できます。

送信先は本番と `http://localhost:5173` の 2 つだけです。トークンは接続先ごとに分け、本番用をローカルへ自動転送しません。任意権限と拡張の送信先は 5173 ポートを指定しています。

## 配布用 zip

リポジトリのルートで `npm run extension:zip`（Node 24）を実行します。`dist/extension/linkshelf-extension-0.1.0.zip` が生成されます。許可した実行ファイル・文言・アイコン・この手順書だけを格納します。zip は git 対象外です。

## 構成と権限

- `manifest.json`：Manifest V3、モジュール形式のサービスワーカーと commands。
- `background.js`：保存の窓口、Chrome API とバッジ。
- `core.js`：URL 検証、応答解釈、保存、処理中の共有、バッジ寿命。`core.d.ts` はテスト用の型。
- `popup.*`・`options.*`・`style.css`：結果と設定の画面。
- `_locales/ja/messages.json`：画面・エラー・manifest の文言を一括管理。`strings.js` は参照用。
- `icons/icon-192.png`：既存の `public/icon-192.png` のコピー。

`activeTab` はボタン・キー操作時の現在タブの URL、`storage` はローカルトークン保存に必要です。必須のホスト権限は `https://linkshelf.0030514.xyz/*`、任意のホスト権限は `http://localhost:5173/*` だけです。`tabs`・`<all_urls>`・コンテンツスクリプト・外部コードは使いません。

ブラウザー回帰確認は `npm run dev` の起動後、`http://localhost:5173/tests/extension-browser.html` を開きます。実際の画面コードを模擬 Chrome API で実行し、結果を表示します。トークンの実保存や API 通信はしません。

確認元：[Chrome activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)・[拡張からの通信](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)・[権限の match patterns](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns)（2026-10-26）。
