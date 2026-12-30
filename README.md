# ShareTimer

複数人で共有できるカウントダウンタイマー。アカウント登録は不要で、セッションを作成した端末が管理者となり、他の端末は閲覧のみを行う。

## 特徴

- セッション URL の共有だけで参加できる。
- サーバ主導の状態を WebSocket で全端末へリアルタイム配信する。
- 管理者は `localStorage` のトークンで認可され、タイマーを操作できる。
- タイムアウト時は全端末でアラームが 1 回鳴る（音量と停止は端末ローカル）。
- NTP 方式の時刻同期と Web Audio スケジューリングで全端末の同時発音を優先する。
- セッションは最後の管理操作から 24 時間で自動削除される。

## 技術構成

- ホスティング: Cloudflare Workers + Durable Objects（1 セッション = 1 DO、SQLite storage）
- 同期: WebSocket（Hibernation 配信）+ REST（管理操作）
- フロント: 素の TypeScript（Vite+ でビルド、Workers の静的アセットとして同一オリジン配信）
- アラーム音源: 同梱 WAV を Web Audio でスケジュール再生

## 開発

Node.js と pnpm は mise（`.mise.toml`）で管理する。

```sh
mise install
pnpm install
pnpm dev       # クライアントをビルドして http://127.0.0.1:8787 で起動
pnpm preview   # ビルド済みクライアントのままサーバのみ起動
pnpm assets    # favicon・アイコン・OGP 画像の再生成とテーマ色反映（初回は pnpm exec playwright install chromium が必要）
```

## テスト

```sh
pnpm typecheck      # 型チェック（worker / client / tooling）
pnpm test           # Vitest（ユニット + Workers ランタイム統合）
pnpm run spec:check # Quint 仕様検証 + MBT
pnpm e2e            # Playwright E2E
pnpm vrt            # Playwright VRT（スクリーンショット比較）
```

VRT ベースライン（`-linux.png`）は Linux CI で管理される。PR で意図的な差分がある場合は `vrt:accepted` ラベルを付与し、`main` マージ後の CI で自動更新する。ローカル更新は `pnpm vrt:update`。
