# linkshelf

karakeep の置き換えとして作る、自分専用のブックマーク Web アプリ（Cloudflare Workers + D1、PWA）。

## 正本のドキュメント

- 要件・仕様：`docs/requirements.md`
- 画面設計：`docs/design/screens.md`（見た目は `docs/design/mockup.html`）

仕様を変えたら、これらのドキュメントも同じコミットで更新する。

## 守ること

- **デプロイ前に必ずユーザーに確認する。** 本番への反映（`wrangler deploy`、`main` への push による自動デプロイ、インデックスページ `C:/Users/taiki/Documents/Personal Lab` の更新を含む）は、ユーザーの了承なしに行わない。ユーザーから伝えたいことがある
- GitHub リポジトリの作成や push など外部への操作も、事前にユーザーに確認する
- `migration/data/` には karakeep のエクスポート（個人データ）がある。git に入れない（`.gitignore` 済み）。中の HTML は第三者由来なので、そのまま画面に埋め込まない
- Secret（`SETUP_SECRET`、API キー暗号化の鍵など）の値をリポジトリやドキュメントに書かない
- ユーザーは音声入力で指示するため、誤字・誤変換は文脈から推測して対応する
