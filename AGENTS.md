# ShareTimer - AI Instructions

リアルタイム共有タイマーアプリケーション（Cloudflare Workers + Durable Objects + 素の TypeScript / Vite+ + Playwright）。

## 設計原則（不変の方針）

- アラームの出力遅延補正（`AudioContext.outputLatency` による前倒し、手動キャリブレーション、音響ループバック実測）は行わない。`outputLatency` は推定値で環境によっては大きく外れるため、期限ちょうどの時刻にスケジュールする。
- ユーザー管理（アカウント登録）は行わず、管理者の認可は `localStorage` のトークンのみで扱う。
- `extend` 操作では `endsAt` のみを延長し、`durationMs` は最後に `set` した初期値を維持する（UI の分・秒入力欄の上書きを防ぐため）。

## 開発ルール

- パッケージマネージャーは `pnpm` を使用する。
- コード変更後は `pnpm typecheck` および `pnpm test` が通過することを確認する。
- 音声の確認・検証には `earshot`、テスト作成・修復には `playwright-test-*`、Web 標準の UI・CSS・アクセシビリティ実装には `modern-web-guidance` スキルを活用する。