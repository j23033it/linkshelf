# linkshelf 要件・仕様（ドラフト v0.9）

> 仮称。karakeep の置き換えとして、X のポストとウェブページを「あとで読む」感覚で保存し、AI でタイトル要約・詳細要約・タグ付けをする自分専用の Web アプリ。
> 実装は Sol 6.1 に委譲する前提。未確定事項は末尾の「未決事項」を参照。

## 0. 開発の進め方

- **デプロイ（`wrangler deploy` など本番環境への反映）の前に、必ずユーザーに一度確認する。** ユーザーから伝えたいことがあるため、確認なしにデプロイしない
- ユーザーは音声入力で指示するため、誤字・誤変換は文脈から推測して対応する

## 1. 目的

- Docker の自前ホスティングをやめ、Cloudflare 上で運用の手間をほぼゼロにする
- AI 処理は AI サービスの API を使う。API キーはアプリの設定画面から入力する
- X のポストだけでなく、ブラウザのブックマークに入れるほどでもないウェブページも気軽に保存する

## 2. 利用者・前提

- 利用者は本人 1 人のみ（マルチユーザー対応はしない）
- スマホは iPhone。主な閲覧はスマホで行い、ホーム画面に追加した PWA として使う
- PC では Chrome を使う

## 3. 提供形態

| 形態 | 役割 |
|---|---|
| Web アプリ（本体） | 保存・一覧・詳細・検索・設定のすべて。PC・スマホのブラウザから使える |
| PWA | 本体をホーム画面に追加できるようにする（manifest、アイコン、standalone 表示） |
| iOS ショートカット | iPhone の共有メニューから URL を保存する。iOS の PWA は共有メニューに出せないため、この方法で代わりにする |
| Chrome 拡張 | PC で今のタブをボタン 1 回（またはショートカットキー）で保存する。本体の API を呼ぶだけの薄い拡張にする |

## 4. 機能要件

### 4.1 保存（取り込み）

| ID | 内容 |
|---|---|
| F-01 | URL を 1 件ずつ保存できる。対象は X の URL と一般のウェブページ URL |
| F-02 | iPhone の共有メニューから、iOS ショートカット経由で保存できる。ショートカットの作り方は手順書として用意する |
| F-03 | PC の Chrome 拡張から、今のタブを保存できる。保存できたかどうかをアイコンのバッジなどで返す |
| F-04 | 本体の画面の入力欄に URL を貼り付けても保存できる |
| F-05 | 同じ URL（正規化後）が既にあれば重複保存しない。x.com / twitter.com / mobile.twitter.com の違いや、`?s=20` などの追跡パラメータは正規化する |
| F-06 | 保存時にページ本文を取得して保存しておく（AI 処理と全文検索に使う） |

**段階 2 の保存契約**

- X の canonical URL はユーザー名に依存しない `https://x.com/i/status/{ポストID}`。`x.com` / `twitter.com` / `mobile.twitter.com` / `mobile.x.com` / `fxtwitter.com` / `vxtwitter.com` / `fixupx.com` / `fixvx.com` と各 `www.` 付き、`/i/web/status/`、画像・動画の接尾辞を同一視し、クエリをすべて除く。X のポスト以外（プロフィール・記事等）はクエリとフラグメントを除き、ホストとパスを保って `web` 種別で URL だけ保存する。HTML は取得せず、`fetch_status=failed, fetch_error=unsupported_x_url` として再試行から除外する
- Web は HTTP(S) のみ。スキーム・ホストの小文字化、既定ポートとフラグメントの除去を行う。大文字小文字を区別せず `utm_*`、`fbclid`、`gclid`、`dclid`、`gbraid`、`wbraid`、`msclkid`、`twclid`、`mc_cid`、`mc_eid`、`ref_src`、`ref_url`、`igshid`、`igsh`、`_ga`、`_gl` を除く。それ以外のクエリの順序・重複・エスケープ・内容先頭の `?` は保持する。認証情報付き URL は拒否する
- `POST /api/ingest` は `ios` / `extension` 用 Bearer トークン、`POST /api/items` はセッション cookie と完全一致の Origin で認証する。JSON は `{url}` または `{text}`。共有テキストでは最初の HTTP(S) URL を使う。`source` は認証された入口から `share` / `extension` / `web` に決める
- 新規は HTTP 201、重複は HTTP 200。JSON は `{ok:true,id,duplicate,canonical_url}`。失敗は HTTP 4xx / 5xx と `{error:機械可読コード}`（入力検証では `ok:false` も付く）。保存成功は本文取得の成功を意味しない
- UNIQUE 制約で同時保存も 1 件にする。登録後すぐ応答し、`waitUntil` で本文を取得する。重複保存時は本文取得を開始し直さず、既存 ID を返す
- Web の取得は全体 12 秒、リダイレクト 5 回、展開後 1 MiB まで。HTMLRewriter で 1 回だけ解析し、`article` → `main` → 本文全体を優先する。`body` 省略にも対応し、head/script/style/nav/header/footer/aside 等は除外する。本文の収集上限、または解析イベント 256 回で入力ストリームを打ち切る（後者は `html_parse_limit` を記録）。通常は 512 バイトずつ解析し、script/style 内は 4 KiB ずつ渡す。後半の内容は取得しない場合がある。タイトルは `og:title` → `title`、サイト名は `og:site_name` → ドメイン、著者はメタ情報から取る。文字コードは BOM（UTF-8 / UTF-16LE / UTF-16BE）→ HTTP ヘッダー → 先頭 4 KiB の実際の meta → UTF-8。コメントや script 内の宣言は無視し、Shift_JIS / EUC-JP にも対応する
- HTML は永続保存せず、本文は最大 30,000 文字（UTF-16 コード単位）のテキストだけを保存する。PDF 等はファイル名を仮タイトルにして本文未取得とする。取得失敗でも URL を残し、`fetch_status` と `fetch_error` に記録する。本文取得と AI の処理状態は独立させる

### 4.2 X ポストの取得範囲

| ID | 内容 |
|---|---|
| F-07 | 保存したポストの本文・投稿者・画像 URL を取得する |
| F-08 | **セルフスレッド**：同じ投稿者が自分のポストに返信して続けているもの（長文を分割したスレッド）は、つながっている分をまとめて 1 件として扱い、要約の対象にする |
| F-09 | 他者への返信でも保存した本人の本文・引用を取得する。他者へ向かう返信の辺で上方向の探索を止め、相手の本文や他者からの返信は含めない |
| F-10 | **引用ポスト**：引用元のポストの本文も取得し、要約の対象に含める。詳細画面では引用元が分かるように表示する |

| F-11 | セルフスレッドは「取得できた範囲」を要約する。全件取れたとは限らないため、詳細画面に「スレッドの一部のみの可能性あり」と表示できるよう状態を持つ |

**取得方法（2026-10-26 に Sol 6.1 が調査・実測）**

| 用途 | 第一候補 | 予備 |
|---|---|---|
| 本文・投稿者・画像・日時（長文の全文を含む） | FxTwitter API v2 `GET https://api.fxtwitter.com/2/status/{id}` | vxTwitter `GET https://api.vxtwitter.com/i/status/{id}` → Syndication `cdn.syndication.twimg.com/tweet-result`（長文は省略される） |
| 引用元の本文 | FxTwitter の `status.quote` | vxTwitter の `qrt` |
| セルフスレッド（上方向・下方向） | FxTwitter `GET /2/thread/{id}`。返った末尾の ID でもう一度呼び、ID で重複を除いて結合する | 上方向だけなら `replying_to.status` を 1 件ずつたどる |

- `/2/thread` は、同じ投稿者で、かつ直前のポストへの返信になっているものだけを返すことを実測で確認済み。ただし長いスレッドは途中で切れることがあり、全件の取得は保証されない
- `/2/conversation` はページ送りで 404 になる不具合（Issue #2087）があるため使わない
- Nitter 系は X からの停止要求があり、公式リポジトリもアーカイブされたため使わない
- X の公開ページの HTML を直接取得する方法は、X の規約で禁止されているスクレイピングに当たるため使わない
- 注意：FxTwitter / vxTwitter は X 公式ではない。X の規約上の扱いは保証されない（個人利用の範囲で使う判断）。2026-10-26 に司令塔が Workers の東京エッジから FxTwitter `/2/status`・`/2/thread` と vxTwitter の HTTP 200 を確認済み。取得に失敗した場合は、URL だけ保存して「本文未取得」として扱う
- 段階 2：X 取得は全体 24 秒、各 API 呼び出し 4 秒、各応答 1 MiB まで。スレッド API は末尾 ID を使って最大 4 回、不足する上方向は status API で最大 4 件たどる。同一投稿者（ID 優先）かつ返信先 ID が連続する、保存ポストを含む 1 本だけを結合する（候補は最大 256 投稿）。他者への返信で始まる本人の投稿も残し、他者の投稿・無関係な投稿は含めない
- `thread_partial=1` は取得失敗・返信先 ID の欠落・返信連鎖の欠損や分岐・呼び出し／投稿数上限・末尾再取得後も伸び続ける場合・本人の祖先にたどり切れない場合・本文切り詰め・予備 API 使用時に限る。複数投稿でも欠損の根拠がなければ 0 とし、無関係な他者の投稿が応答に混じるだけでは立てない。Syndication の本文は省略の可能性を `fetch_error=syndication_may_truncate` に残す（本文があれば `fetch_status=done`）
- `quoted_content` は引用元の `{post_id,url,author:{name,screen_name},text}` の配列を JSON TEXT で保存する。同じ引用 ID は 1 件にまとめ、引用の再帰取得はしない。引用本文は合計最大 30,000 文字（UTF-16 コード単位）。引用元が取得不能の場合は `fetch_error=quote_unavailable`。`content_text` はスレッド本文だけを順に結合し、引用は別に保持する

### 4.3 AI 処理

| ID | 内容 |
|---|---|
| F-20 | 未処理のアイテムに対して、タイトル要約・詳細要約・タグを生成する |
| F-21 | 出力はすべて日本語。英語などのポストやページも日本語で要約する |
| F-22 | タイトル要約：スマホのホーム画面で 2 行以内に収まる長さ。目安は全角 28〜36 文字、上限 40 文字 |
| F-23 | 詳細要約：要点の箇条書き 3〜5 個と、短い本文（200〜400 文字程度） |
| F-24 | タグ：AI が 1 件につき 1〜4 個付ける。既存タグを優先して使い、新規タグは本当に必要なときだけ作る（タグが無秩序に増えるのを防ぐ）。付け方は Q14 |
| F-25 | 処理に失敗したものは理由を記録し、次回の実行で再試行する（上限 3 回） |
| F-26 | 詳細画面から手動で「再要約」を実行できる |
| F-27 | 実行タイミング：保存直後にバックグラウンドで処理を始める。取りこぼしや失敗分は Workers の Cron（例：15 分ごと）で拾う |
| F-28 | AI の出力は JSON Schema（構造化出力）で受け取り、検証してから保存する |
| F-29 | 使いすぎ防止：1 日あたりの処理件数の上限（既定 100 件）。上限に達したら翌日に持ち越す。**karakeep から移行したアイテムの初回処理には、この上限と費用の上限（4.6）を適用せず一気に処理する**（8 章） |
| F-29a | **暴走防止（費用の上限）**：一定時間内に一定額以上を使ったら、AI の呼び出しを止める。詳細は 4.6 |

### 4.4 閲覧

| ID | 内容 |
|---|---|
| F-30 | ホーム：保存日時の新しい順に一覧表示。各行はタイトル要約・種別（X / Web）・ドメインまたは投稿者・タグ・保存日 |
| F-31 | AI 処理前のアイテムは、元のタイトル（または本文の先頭）を仮に表示し、「処理待ち」と分かるようにする |
| F-32 | 詳細画面：詳細要約、タグ、元のタイトル・投稿者、引用元、保存日、元ページへのリンク |
| F-33 | X のアイテム：iPhone では「X アプリで開く」だけを置く。PC では「ブラウザで開く」を置く。ウェブページはどの端末でも「ブラウザで開く」 |
| F-34 | タグでの絞り込み、キーワード検索（タイトル・要約・本文） |
| F-35 | アイテムの削除、タグの手動編集 |
| F-36 | **リスト**：リストにアイテムを入れて整理する。1 つのアイテムを複数のリストに入れられる。**アイテムをどのリストに入れるかは AI が決める**（F-20 の呼び出しで、各リストの説明を基準に 0 個以上選ぶ） |
| F-37 | リストの作成・名前・説明・アイコン（絵文字）の変更・削除は利用者が行う。説明は AI の振り分け基準になる。AI はリストを新しく作らない。リストを削除しても中のアイテムは消えない |
| F-38 | **タグとリストは基本的に AI が付ける。** 利用者が付ける操作は前面に出さず、詳細画面の ⋯ メニュー「タグ・リストを修正」からだけ直せる。保存時にタグやリストは選ばせない |
| F-39 | 画面下のタブバー（ホーム / リスト / タグ / 設定）と検索ボタンから、リスト別・タグ別の一覧や検索結果を開ける（画面は `design/screens.md`） |
| — | 条件で自動的に集めるリスト（スマートリスト）は作らない |
| — | 既読・アーカイブ機能は作らない |

### 4.5 設定

| ID | 内容 |
|---|---|
| F-40 | AI の API キーを設定画面から入力・変更・削除できる |
| F-41 | 使う AI サービスとモデルを設定画面で選べる。対応するのは OpenAI / Google（Gemini）/ DeepSeek の 3 つ（Q13） |
| F-42 | 「接続テスト」ボタンで、入力したキーとモデルで実際に呼び出せるか確認できる |
| F-43 | 保存したキーは画面に再表示しない（末尾 4 文字だけ表示） |
| F-44 | 1 日あたりの処理件数の上限（F-29、既定 100 件）を設定できる |
| F-45 | iOS ショートカット・Chrome 拡張・MCP で使う API トークンを用途ごとに発行・再発行できる。トークンに有効期限は設けず、再発行するまで使い続けられる（一度設定すれば再認証を求めない） |
| F-46 | 費用の上限と、直近の使用量（件数・トークン数・推定費用）を設定画面で確認できる。停止中は再開ボタンを表示する |

### 4.6 AI 呼び出しの共通仕様と暴走防止

- 3 社とも OpenAI 互換の API（Chat Completions）で呼べるため、呼び出し部分は 1 つにまとめ、接続先（ベース URL）とモデル名だけを切り替える
- すべての AI 呼び出しは **Cloudflare AI Gateway** を経由させる。ログ・費用の記録・制限を Cloudflare 側で行う
- 制限は 2 段構えにする
  1. **AI Gateway の Spend limits（費用の上限）**：日単位（ローリング）で金額の上限を設定し、超えたら Gateway が呼び出しを止める。リクエスト数の上限（Rate limiting）は使わない
  2. **アプリ側の停止スイッチ**：AI の応答に含まれるトークン数を記録し、設定した単価から費用を推定する。「直近 1 時間で X ドル」「直近 24 時間で Y ドル」を超えたら AI 処理を停止状態にし、手動で再開するまで呼ばない。Spend limits は日単位までなので、1 時間の上限はこちらで担う。Gateway が料金を把握していないモデル（Spend limits が効かない場合）の保険も兼ねる
- 停止したらホーム画面に分かるように表示する
- 上限の初期値：直近 1 時間で 0.5 ドル、直近 24 時間で 2 ドル（AI Gateway の日単位の上限も 2 ドル）。設定画面から変更できる
- AI Gateway の Spend limits は 2026-06 時点でオープンベータ。DeepSeek と Gemini の料金に対応しているかは実装前に確認する

### 4.7 ログイン（パスキー）

Cloudflare Access は使わない（ログインの頻度が高く使い勝手が悪かったため）。アプリ自身がパスキーで認証する。

| ID | 内容 |
|---|---|
| F-50 | 画面へのログインはパスキー（WebAuthn。iPhone では Face ID、PC では Windows Hello や Google パスワードマネージャーなど）で行う。パスワードやメールでのログインは作らない |
| F-51 | ログイン状態は長く保つ：セッション cookie（`HttpOnly` / `Secure` / `SameSite=Lax`）の有効期限は 400 日。アクセスのたびに期限を延ばす（スライディング）。普段使っている限りログインを求めない |
| F-52 | 初回だけパスキーを登録する。登録画面は Workers の Secret に置いた初期設定用の合言葉（`SETUP_SECRET`）を知っている人だけが使える。登録済みのパスキーがあるときは、ログイン中の画面からのみ追加登録できる（iPhone と PC の両方で登録する想定） |
| F-53 | 設定画面で、登録済みのパスキーの一覧と削除、全セッションのログアウトができる |
| F-54 | 未ログインで使える入口は、ログイン画面・保存用 API（`/api/ingest`）・MCP（`/mcp`）だけ。保存用 API と MCP はアプリの API トークン（`Authorization: Bearer`、期限なし、F-45）で認証する |
| F-55 | ログイン失敗が続いた場合はしばらく受け付けない（総当たり対策）。API トークンもハッシュで保存する |

### 4.8 MCP（AI エージェントからの操作）

| ID | 内容 |
|---|---|
| F-60 | linkshelf を MCP サーバーとしても公開する（Streamable HTTP、`https://linkshelf.0030514.xyz/mcp`）。Codex や Claude Code から操作できる |
| F-61 | 認証は API トークン（F-45 で MCP 用のトークンを発行）。Codex では `codex mcp add` で URL とトークンを 1 回登録すれば、以後は再認証なし |
| F-62 | 用意するツール：アイテムの検索・一覧・詳細、リストの一覧・作成・変更・削除、リストへのアイテムの追加・削除、タグの一覧・名前変更・統合、再要約の依頼 |
| F-63 | 削除や統合など元に戻せない操作は、ツールの説明に明記し、対象件数を返してから実行する（確認用の `dry_run` を用意する） |
| F-64 | AI の呼び出しが起きる操作（再要約）も、4.6 の費用の上限の対象にする |

## 5. 非機能要件

- 費用：Cloudflare の無料枠内に収める。AI の API 料金は別途（従量課金）
- Workers 無料プランの CPU 上限（1 呼び出し 10 ms、`waitUntil` を含む）を考慮し、HTML は単一ストリーム解析、入力 1 MiB・収集本文 30,000 文字・解析イベント 256 回に制限する。要約・検索用の本文量を確保しつつ解析を早く打ち切る。ローカル CPU の測定手順は README に記載する
- 認証：本人以外がアクセスできないこと。画面はパスキーでログインする（4.7）。iOS ショートカット・Chrome 拡張・MCP は API トークンで認証する
- API キーの保管：設定画面から入力したキーは、Cron からも使えるようサーバー側（D1）に保存する。保存時は暗号化し（AES-GCM）、暗号化の鍵は Workers の Secret に置く。キーはブラウザに返さない
- 保守：サーバー管理なし。デプロイの方法は 10 章（実行前にユーザーへ確認。0 章）
- データ：全件を JSON でエクスポートできる

## 6. 構成案

```
[iOS ショートカット / Chrome 拡張 / 本体の入力欄]
        │ POST /api/ingest（API トークン）/ 本体の画面
        ▼
[Cloudflare Workers]
  ├ 静的配信: Web アプリ（PWA 対応）
  ├ API: 保存・一覧・詳細・検索・タグ編集・削除・設定・エクスポート
  ├ 本文取得: X（セルフスレッド・引用を含む）/ Web（HTML から本文抽出）
  ├ AI 処理: 保存直後（バックグラウンド）+ Cron で未処理分を処理 → AI サービスの API
  └ D1（SQLite）: 7 章のテーブル、FTS5（trigram）で全文検索
```

## 7. データモデル

正本は `migrations/` の SQL。以下は概要。

- `items`: id, url, canonical_url (UNIQUE), kind (`x` | `web`), source_title, author, site_name, content_text, quoted_content, thread_post_ids, thread_partial（F-11）, image_urls, published_at, fetch_status (`pending` | `fetching` | `done` | `failed`), fetch_error, fetch_attempts, fetch_attempted_at, fetched_at, title_summary, detail_summary, status (`pending` | `processing` | `done` | `failed`), error, retry_count, source (`share` | `extension` | `web` | `karakeep`), created_at, processed_at
- `tags`: id, name
- `item_tags`: item_id, tag_id
- `lists`: id, name, icon, description, created_at
- `list_items`: list_id, item_id, added_by (`ai` | `user`), added_at
- `settings`（id = 1 の 1 行だけ）: ai_provider, ai_model, ai_api_key_encrypted, ai_api_key_last4, daily_limit, cost_limit_1h, cost_limit_24h, price_input_per_mtok, price_output_per_mtok, ai_paused
- `ai_usage`: id, item_id（接続テストでは空。アイテムを消しても費用の記録は残す）, provider, model, input_tokens, output_tokens, estimated_cost, created_at
- `api_tokens`: id, name, purpose (`ios` | `extension` | `mcp`), token_hash, created_at, last_used_at
- `passkeys`: id, credential_id, public_key, sign_count, transports, name, created_at, last_used_at
- `sessions`: id, token_hash, created_at, last_seen_at, expires_at, user_agent
- `auth_failures`: id, ip_hash, created_at（ログイン・合言葉の試行。照合の前に枠を確保し、成功したら消す。15 分で 10 回を超えたら拒否。IP はハッシュで持つ）
- `webauthn_challenges`: id_hash, challenge, purpose, session_id, expires_at（5 分・使い捨て）
- `auth_options`: id, ip_hash, created_at（ログイン・登録の開始要求の回数。IP ごとに 1 分 20 回まで。未使用のチャレンジは全体で 1,000 件まで）
- `items_fts`: items の全文検索（FTS5、`tokenize='trigram'`。トリガーで同期）。trigram は 3 文字以上の語にしか効かないため、1〜2 文字の検索は LIKE などで別に扱う

共通：日時はすべて UTC の Unix ミリ秒。配列（thread_post_ids、image_urls、transports）は JSON の文字列。ID は UUID の文字列。

`0002_content_fetch.sql` で本文取得の状態・試行回数・最終試行日時・取得日時と投稿日を追加する。`fetch_error` は取得失敗の理由または取得できた本文への注意（予備 API の省略・引用元未取得）を表す。AI 用 `status/error/retry_count` とは別で、段階 2 は AI 用の状態を変更しない。`fetchItemContent(db,id)` を再試行の呼び出し口とし、60 秒以上止まった `fetching` を回収できる。CPU 超過などで中断されても合計 3 回までとし、上限に達した停止中の取得は `failed / fetch_attempts_exhausted` にする。新しい `fetching` は奪わず、`unsupported_x_url` は再試行しない。Cron 自体は段階 3 で作る。

## 8. karakeep からの移行

### 8.1 方針

- 移行機能はアプリには付けない。ユーザーから受け取ったエクスポートファイルを使って、使い捨てのスクリプトで一度だけ取り込む
- 元の保存日時（`createdAt`）を `created_at` として引き継ぎ、ホームの並び順を保つ
- karakeep のタグは残し、新しいアプリの最初のタグ一覧として使う（F-24 の「既存タグを優先」の土台になる）
- 要約は残さず、取り込んだアイテムは `pending` として新しい形式で作り直す。初回処理は 1 日の件数の上限と費用の上限を適用せず一気に処理する（約 200 件）。移行が終わったら通常の上限（1 日 100 件、費用の上限）に戻る
- 取り込み後に件数と重複を確認する

### 8.2 受け取ったエクスポートの内容（karakeep-data-2026-10-26.zip）

- 置き場所：`migration/data/`（個人のデータを含むため git には入れない。`.gitignore` 済み）
- 取り込みに使うファイル：`karakeep-export/data/bookmarks.json`（201 件）、`data/tags.json`（54 件）、`data/lists.json`・`data/list_bookmarks.json`（リスト 1 件・5 件）
- ブックマーク 201 件の内訳：リンク 200 件（うち x.com が 175 件）、テキスト 1 件（URL なしの貼り付け文章）
- 保存日時の範囲：2026-08-22 〜 2026-10-24
- タグ：54 件。1 件あたり 0〜5 個。半数近くは 1 件にしか使われていない（プロジェクト名など）
- リスト：「Cloudflare」の 1 件だけ（5 件）
- 画像・スクリーンショット・HTML の保存ファイル（assets、約 44MB）も含まれる
- karakeep 側の `summary` は全件空。タイトルは karakeep / Hermes が付けたもの

### 8.3 取り込みのルール

| 項目 | 扱い |
|---|---|
| URL | `content.url` を使い、F-05 の正規化（`?s=12` などの除去）をして重複を除く |
| 種別 | x.com / twitter.com は `x`、それ以外は `web` |
| 本文（X） | 取り込み時に FxTwitter で取り直す（セルフスレッド・引用を取るため）。失敗したら karakeep の `content.description` を本文の代わりにする |
| 本文（Web） | karakeep の `content.htmlContent` からテキストだけを取り出して使う（HTML はそのまま表示しない。第三者の HTML のため）。空なら取り込み時に取り直す |
| 元タイトル | `content.title`（なければ `title`）を `source_title` にする |
| 投稿者 | `content.author` |
| タグ | 全 54 件をそのまま作り、付いていたタグも引き継ぐ |
| リスト「Cloudflare」 | 同じ名前・アイコン（☁️）のリストを作り、5 件をそのまま入れる。説明は「Cloudflare の製品・運用に関するもの」とし、移行後の AI 処理でほかのアイテムも振り分け対象にする |
| テキスト 1 件 | 取り込まない。本文は `migration/data/excluded-text-bookmark.md` に残してある（git 管理外） |
| 画像などの保存ファイル（assets） | 取り込まない。zip は手元にバックアップとして残す |
| `source` | `karakeep` |

## 9. 未決事項

| ID | 質問 | 状態 |
|---|---|---|
| Q1 | スマホの OS | 決定：iPhone |
| Q2 | 提供形態 | 決定：Web アプリ本体 + PWA + Chrome 拡張（+ iOS ショートカット） |
| Q4 | karakeep の移行 | 決定：移行する。ファイルを受け取ってスクリプトで取り込む |
| Q5 | 既読・アーカイブ | 決定：不要 |
| Q6 | X のスレッド・引用 | 決定：セルフスレッドと引用を対象にする。他者への返信も本人の本文・引用を保存し、相手の本文は含めない |
| Q7 | 要約の言語 | 決定：日本語固定 |
| Q9 | AI 処理の方式 | 決定：AI サービスの API を使う。キーは設定画面から入力する（ChatGPT のサブスク枠を使う案は取りやめ。経緯は付録 A） |
| Q10 | X のセルフスレッド・引用の取得方法 | 決定：FxTwitter API v2 を第一候補にする（4.2）。セルフスレッドは取得できた範囲を要約する |
| Q11 | karakeep の要約・タグ | 決定：タグは残し、要約は作り直す |
| Q12 | iPhone での X の開き方 | 決定：X アプリで開くボタンだけ置く |
| Q13 | 対応する AI サービス | 決定：OpenAI / Google / DeepSeek の 3 つから設定画面で選べるようにする |
| Q14 | タグの付け方 | 決定：要約と同じ LLM の呼び出しで、既存タグの一覧を渡して選ばせる。合うものがなければ新規タグを 1 件につき最大 1 個まで提案させる。埋め込み・分類モデルは、タグが 100 個を超えるなど必要になったら候補の絞り込み用に追加を検討する |
| Q16 | リスト機能 | 決定：リスト機能を作る。リストは利用者が作り、アイテムの振り分けは AI が行う（F-36〜F-38）。karakeep のリスト「Cloudflare」はそのまま移す |
| Q17 | karakeep の URL なしテキスト 1 件 | 決定：取り込まない |
| Q15 | 暴走防止の上限の値 | 決定：直近 1 時間で 0.5 ドル、直近 24 時間で 2 ドル。リクエスト数の上限は設けない |

## 10. デプロイと公開

既存の自作アプリ（`../tuis-bus-timetable`、`C:/Users/taiki/Documents/Personal Lab`）と同じ運用に合わせる。詳しい手本は `../tuis-bus-timetable/docs/03_Cloudflare運用.md`。

| 項目 | 設定 |
|---|---|
| ドメイン | `linkshelf.0030514.xyz`（全アプリ共通のドメイン `0030514.xyz` のサブドメイン） |
| Worker 名 | `linkshelf` |
| `wrangler.jsonc` | `routes` に `{ "pattern": "linkshelf.0030514.xyz", "custom_domain": true }`。`workers_dev: false`、`preview_urls: false`。設定の正本は `wrangler.jsonc` |
| デプロイ | GitHub の非公開リポジトリの `main` に push → Workers Builds で自動デプロイ（既存アプリと同じ）。非本番ブランチの自動ビルドは無効 |
| 認証 | Cloudflare Access は使わない。アプリ自身のパスキー認証（4.7）。`SETUP_SECRET` は `wrangler secret` で設定 |
| Secret | API キー暗号化用の鍵などは `wrangler secret` で設定。ドキュメントやリポジトリに値を書かない |

### 10.1 インデックスページへの追加

- 自作アプリの一覧ページ https://index.0030514.xyz/ に linkshelf のカードを追加する
- ソース：`C:/Users/taiki/Documents/Personal Lab/app/page.tsx` の一覧（`title` / `description` / `href` / `category`）に 1 件追加する
- `href` は `https://linkshelf.0030514.xyz`。説明文とカテゴリは追加時に決める
- インデックスページも push で自動デプロイされるため、**linkshelf 本体のデプロイと同じく、反映前にユーザーに確認する**

## 付録 A. ChatGPT のサブスク枠を使う案の検討経緯（取りやめ）

2026-10-25〜26 に検討した。手間が大きいため、API を使う方式に切り替えた。

- Sign in with ChatGPT：規約（https://openai.com/policies/sign-in-with-chatgpt-terms/ §1）で、トークンをリモートやマネージドの環境に保存し続けることが禁止されている。Cloudflare 上での利用は不可。自分の PC で動かすなら可能
- Codex CLI（`codex exec`）：PC での定期実行は公式に可能。GitHub Actions での利用は「上級者向け」で、API キーが推奨とされている
- Meta の Muse アプリ：自作のサービスと連携する仕組みが見当たらず、土台にできない
- Codex Cloud：定期的に自動で起動できるかが確認できなかった
