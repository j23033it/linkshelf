# linkshelf

karakeep の置き換えとして作る、自分専用のブックマーク Web アプリ（Cloudflare Workers + D1、PWA）。

## 正本のドキュメント

- 要件・仕様：`docs/requirements.md`
- 画面設計：`docs/design/screens.md`（見た目は `docs/design/mockup.html`）

仕様を変えたら、これらのドキュメントも同じコミットで更新する。

## 守ること

- **デプロイ前に必ずユーザーに確認する。** 本番への反映（`wrangler deploy`、本番の D1 へのマイグレーション適用、インデックスページ `C:/Users/taiki/Documents/Personal Lab` の更新を含む）は、ユーザーの了承なしに行わない。デプロイ先はユーザー指定のドメイン `linkshelf.0030514.xyz`（Cloudflare のカスタムドメイン）。linkshelf は `main` に push しても自動デプロイされない。手順は `docs/requirements.md` の 10 章
- GitHub リポジトリの作成や push など外部への操作も、事前にユーザーに確認する
- `migration/data/` には karakeep のエクスポート（個人データ）がある。git に入れない（`.gitignore` 済み）。中の HTML は第三者由来なので、そのまま画面に埋め込まない
- Secret（`SETUP_SECRET`、API キー暗号化の鍵など）の値をリポジトリやドキュメントに書かない
- **余計な請求を絶対に発生させない。** Cloudflare は無料プランのまま使う（有料プラン前提の機能は使わない。上限に達したら課金ではなくエラーで止まる機能だけを使う）。AI の API（OpenAI / Google / DeepSeek）は従量課金なので、呼び出しが増える経路（再試行の重複、無限ループ、上限の判定漏れ、画像の変換）を作らない。迷ったら止まる側（fail-closed）に倒す
- ユーザーは音声入力で指示するため、誤字・誤変換は文脈から推測して対応する
