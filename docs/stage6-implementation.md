# 段階 6：Chrome 拡張・iOS ショートカット手順書

2026-10-26。コミット・push・デプロイ・Cloudflare リソースの変更・ストア公開は行っていない。`migration/data/` は読んでいない。有料 AI API は呼んでいない。

## Chrome 拡張

`extension/` をそのまま読み込む Manifest V3。依存・ビルド・外部コードは不要。

- `manifest.json`：action の popup、モジュール service worker、commands、options。
- `background.js`：保存の唯一の窓口。popup からは自身の拡張 ID と popup URL のメッセージだけを受ける。キー操作も同じ保存関数を使う。
- `core.js`：ブラウザ API から独立した URL 判定・接続先選択・応答解釈・保存・処理中の共有・バッジ管理。`core.d.ts` は Vitest の型検査用で配布には不要。
- `popup.html/js`：開くと 1 回保存。成功・重複・失敗理由、重複時の既存アイテムリンク、設定ボタン。
- `options.html/js`：接続先とトークン。端末への平文保存・同期しないことを表示。接続先ごとにトークンを分け、空欄の保存で削除する。
- `style.css`：既存ガイドと同じ配色、OS のライト / ダーク、ラベル・status・フォーカス表示。
- `_locales/ja/messages.json`：manifest・画面・エラー・バッジの文言を一括管理。`strings.js` は `chrome.i18n` の参照口。
- `icons/icon-192.png`：既存の `public/icon-192.png` をそのままコピー。
- `README.md`：読み込み、トークン、ショートカット変更、ローカル確認、zip の手順。

### 権限と接続先

必須は `activeTab`（ユーザー操作時だけ現在タブの URL を読む）、`storage`（端末の local 保存）、`https://linkshelf.0030514.xyz/*`（service worker の API 通信）。`tabs`・`<all_urls>`・content script は使わない。Chrome 公式の [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) は、URL の取得と action / commands の両方で権限が付与されることを説明している。

`http://localhost:5173/*` は任意ホスト権限。オプション画面でローカル用トークンを保存したときだけ、最初の非同期処理で権限を要求する。トークンの削除には権限を求めず、URL の保存操作中にも権限ダイアログは出さない。送信先は本番 / localhost の固定 2 件で、任意 URL の設定は設けない。ローカル確認のため採用し、`productionToken` / `localToken` を分けて誤送信を防ぐ。Chrome 公式 [match patterns](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns) に従いポートも指定する。

### 保存と費用の扱い

HTTP(S) 以外・認証情報付き URL は送らない。Bearer と JSON `{url}` だけを `POST /api/ingest` に送信し、cookie は送信せず、リダイレクトは失敗させる。新規は 201 + `ok:true, duplicate:false`、重複は 200 + `ok:true, duplicate:true` と ID を確認する。不整合や壊れた JSON は成功としない。表示に `innerHTML` は使わず、サーバーの任意のエラー本文もそのまま表示しない。

操作開始時にタブの URL と接続設定を並行して読み取り、その値を保存処理に固定する。popup の閉じ直し・連打・commands は、URL・接続先・トークンがすべて同じ場合だけ service worker の処理中 Promise を待ち、追加送信しない。別の対象は `busy` とし、「ほかの保存を処理中です。少し待ってからもう一度」と案内する。待ち行列は設けず、自動送信もしない。全タブ共通で通信は最大 1 件。15 秒で本文受信も含めて打ち切り、自動再試行・定期通信・AI への直接呼び出しはない。JSON の構文エラーだけを応答形式の問題として扱い、本文受信中の通信失敗・中断はタイムアウト / 通信失敗として保存済みの可能性を案内する。サーバーの重複保存は既存 ID を返し、本文取得を再投入しない。

通信中 `…`、成功 `✓`、重複 `=`、失敗 `!`。結果は 4 秒後に消し、次の処理が古いタイマーで消えないよう更新順を管理する。commands は popup を開かず、理由を action の title にも表示する。バッジ操作の失敗で、保存済みを保存失敗に変えない。4 秒の消去は service worker のタイマーで行い、ブラウザー終了等で途中停止する場合の厳密な消去保証はない（余分な alarms 権限は追加しない）。

### 配布

`npm run extension:zip` → `dist/extension/linkshelf-extension-0.1.0.zip`。Node 24 の標準 API だけで STORE 形式の zip を生成する。ファイルの許可リストで実行コード・文言・アイコン・README の 12 件だけを含める。トークン・テスト・一時ファイルを拾わず、zip は git 対象外。

## 保存 API と Origin / CORS

サーバーの実装は変更していない。`src/server/index.ts` は `/api/ingest` を session / Origin 検証から除外し、`requireToken(['ios','extension'])` で認証する。cookie だけでは保存できない。[Chrome 公式の cross-origin requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests) のとおり、ホスト権限のある service worker から送る。content script からは送らず、CORS 許可の拡張は追加しない。

`tests/ingest.test.ts` の拡張 Origin 付き回帰テストで確認した内容：

- `Origin: chrome-extension://…` と正しい extension トークンで 201、同じ URL の再送で 200 + `duplicate:true` / 同じ ID。
- 未設定・誤ったトークンで 401、MCP 用トークンで 403。
- `Access-Control-Allow-Origin` は付けていない。保存 2 回でジョブ送信は 1 回、外部 fetch は 0 回。

このテストはローカル workerd / D1 で HTTP ハンドラーを実行する。Chrome 自体のホスト権限・CORS 適用まで実証するものではない。

## iOS 手順書と確認元

`public/guides/ios.html` を MCP 手順ページと同じ CSS で書き直した。設定で「iPhone 用」を発行し、共有シートの URL / テキスト入力を「テキスト」に揃え、`{text:変数}` を POST する。X の文章共有にも対応するため、最初の HTTP(S) URL を使う API の仕様を説明した。`error` → `ok` → `duplicate` の分岐で通知し、201 / 200 / 4xx・5xx との対応も記載した。各「辞書の値を取得」は必ず元の通信結果を参照する。`ok` / `duplicate` の比較では変数をタップして「種類」を「テキスト」に変更し、「条件」→「次と等しい」で比較値を入力する。条件の追加と「任意」により `true` / `1`、`false` / `0` の表記を扱う。`ok` が成功を示し、`duplicate` が明示的に偽の場合だけ「保存しました」とし、空や想定外の値は応答未確認とする。条件の入れ子と、偽の比較で再利用する変数も指定した。トークンの平文保存・iCloud 同期・共有時の漏えいを明記した。

Apple 公式で確認（2026-10-26）：

- [別のアプリから起動](https://support.apple.com/ja-jp/guide/shortcuts/apd163eb9f95/ios)：詳細 → 共有シートに表示、入力欄の追加、共有シートからの実行。
- [入力を制限](https://support.apple.com/ja-jp/guide/shortcuts/apd8195f96d6/ios)：入力の「すべて」、種類の選択、入力なし時の「停止して応答」。
- [最初の API をリクエスト](https://support.apple.com/ja-jp/guide/shortcuts/apd58d46713f/ios)：URLの内容を取得、表示を増やす、POST、本文を要求、JSON / 変数の送信。
- [辞書の値を取得](https://support.apple.com/ja-jp/guide/shortcuts/apdf01294032/ios)、[条件分岐](https://support.apple.com/ja-jp/guide/shortcuts/apd83dcd1b51/ios)、[通知を表示](https://support.apple.com/ja-jp/guide/shortcuts/apd2175adcab/ios)：応答に応じた通知を組み立てる基礎。条件分岐のページは見出し「次の場合」、本文「もし」と表記が混在している。
- レビュー対応で [条件分岐](https://support.apple.com/ja-jp/guide/shortcuts/apd83dcd1b51/ios) と [変数の種類の変更](https://support.apple.com/ja-jp/guide/shortcuts/apda36b9018b/ios) を再確認：入力・条件欄のタップ、テキストの「次と等しい」、変数エディタの「種類」、条件追加と「任意」の操作を確認した。真偽値をテキストへ変換した結果が実機でどう表示されるかは、この資料だけでは保証しない。
- [同期](https://support.apple.com/ja-jp/guide/shortcuts/apdb3a4240b0/ios)：iCloud 同期時にショートカットの変更が他端末へ反映される。
- [セキュリティリリース](https://support.apple.com/ja-jp/100100)：最新は iOS 27.0.1、iPhone Duo のみ 27.1 と掲載。ただし上記ショートカットガイドの版表示は iOS 26。

未確認：iOS 27 実機の配置・ヘッダ欄と JSON 項目追加の細かな名称・変数選択・真偽値からテキストへの変換結果・条件欄の表示・HTTP エラー時の停止と通知・Safari / X の実共有。公式の記載だけで最新実機の完全一致を主張せず、ページに「表記が違う場合があります」と書いた。標準アクションから HTTP ステータスを直接取得する手順は確認できていないため、JSON で判断する。通信アクション自体が停止した場合は後続通知が出ないことも記載。

## 検証

### レビュー修正後（2026-10-26）

- `tests/extension.test.ts`：本文受信中のタイムアウト、本文の通信切断 / 中断、別キーの処理中拒否と完了後の解除を追加（4 件）。既存の連打・例外時の解除テストは対象キー付きに更新。
- `tests/extension-background.test.ts`：実際の service worker を Chrome API / fetch のメモリ内モックで読み込み、別タブの拒否と同じタブの共有・完了後の再保存、同じ URL での接続先変更、トークン変更、権限待ち中の URL / 設定固定を確認（4 件）。外部通信・端末のトークン保存は行わない。
- `npm test -- tests/extension.test.ts tests/extension-background.test.ts`：2 ファイル・43 件成功。
- `npm run typecheck`：成功。
- `npm test`：19 ファイル・351 件成功。同じ作業ツリーで並行中の段階 7 のテストを含む実行結果。
- `npm run build`：成功。
- `npm run check`：成功。`wrangler deploy --dry-run` のローカル検証のみ。
- `git diff --check -- extension tests/extension.test.ts tests/extension-background.test.ts public/guides/ios.html docs/stage6-implementation.md`：成功。

修正対象は `extension/`、`tests/extension*`、`public/guides/ios.html`、この記録のみ。`migration/` や段階 7 の編集対象には触れていない。commit・push・デプロイ・Cloudflare 上の操作・有料 AI API の実呼び出しは行っていない。

### 初回実装時の記録

- `npm test -- tests/extension.test.ts tests/ingest.test.ts`：49 件成功。
- `npm run typecheck`：成功。
- `npm test`：17 ファイル・335 件成功（既存 299 件 + 追加 36 件）。URL・応答・接続先とトークン分離・未設定・権限拒否・タイムアウト・通信失敗・二重送信抑止・バッジ状態と消去 / 更新を含む。
- `npm run build`：成功。
- `npm run check`：成功。`wrangler deploy --dry-run` のみで本番反映はない。
- `npm run extension:zip`：成功。生成 zip を .NET `ZipFile.OpenRead` で開き、許可した 12 件だけであることを確認。
- `node --check`：拡張の background / options / popup とブラウザー用 fixture の構文検査に成功。
- `npm run dev`：ローカル Vite / Worker が起動。Chrome で iOS 手順の DOM を確認。HTML プレビューで iOS 375px と拡張 320px / 640px の静的な配色・折返し・余白を確認。
- `http://localhost:5173/tests/extension-browser.html`：実際の拡張 HTML / JavaScript を iframe で実行するブラウザー回帰 fixture。Chrome API はメモリ内モックで置き換え、成功・重複・未設定・エラー文言の置換・重複リンク・設定保存・権限要求の順番・拒否・接続先のトークン分離・トークン削除の 17 項目が成功。ローカル D1 / ingest / AI には接続せず、モックの値は端末の storage に保存しない。

T3 の snapshot は 2 回タイムアウトしたため、Chrome のブラウザー接続へ切り替えた。Chrome のスクリーンショットも CDP タイムアウトしたため、実画面のスクリーンショット検証は限定的。拡張を Chrome へ実際に登録した上での activeTab / commands・任意権限の許可ダイアログ・実 HTTP 通信は未確認。ローカル D1 に手動のトークン / 保存データは作成していない。自動テストのトークン・D1 は隔離したテスト環境内だけで、確認用の秘密ファイルは作っていない。
