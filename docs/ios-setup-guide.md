# linkshelf を iPhone で使う（TestFlight 内部テスト）

初回の Apple 側の設定と GitHub Secrets の登録は[移行手順の Phase 1・2](ios-testflight-migration.md)を参照。旧版から移行する場合は、新しいアプリの動作を確認してから同手順の Phase 5 に沿って旧環境を片付ける。

## 初回インストール

1. GitHub Actions の「iOS Build & Test」で `deploy-testflight` が成功したことを確認する。
2. App Store Connect の「マイ App → linkshelf → TestFlight」で処理完了を待つ。自分が内部テストグループに参加していて、対象ビルドがそのグループに配布されていることを確認する。自動配布が無効ならグループにビルドを追加する。
3. iPhone の App Store から Apple の TestFlight を入れる。招待メールを iPhone で開き、リンクから招待を受ける。
4. TestFlight で linkshelf を選び「インストール」をタップする。詳細画面で「自動アップデート」をオンにする。
5. linkshelf を開き、パスキーでログインする。既存の記事が表示され、設定の「更新配信」が「TestFlight」になっていることを確認する。
6. Safari の共有シートから linkshelf に URL を保存し、共有キーの手入力なしで一覧に追加されることを確認する。

## 更新と 90 日の期限

各ビルドの有効期間はアップロードから最大 90 日。インストールし直しても期限は延びない。TestFlight で残り日数とビルド番号を確認し、新しい版があれば「アップデート」をタップする。自動アップデートを有効にしていても、新しいビルドの作成は別途必要になる。

**残り 2 週間を目安に**、新しいビルドがなければ次の手順で配布する。期限切れで起動できなくなった場合も同じ手順で更新する。

1. GitHub の「Actions → iOS Build & Test → Run workflow」で `main` を選び、`upload_testflight` をオンにして新規実行する。同じ実行の再試行ではビルド番号が変わらない。
2. 初回手順の 1・2 に沿って配布を確認する。TestFlight に表示されない場合は、処理状況、内部グループへの割り当て、招待の受諾状況を確認する。
3. iPhone で更新し、TestFlight のビルド番号が新しい実行番号と一致することと、残り日数を確認する。
