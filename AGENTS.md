# ShareTimer

## 設計原則

- アラームの出力遅延補正（`AudioContext.outputLatency` による前倒し、手動キャリブレーション、音響ループバック実測）は行わない。`outputLatency` は推定値で環境によっては大きく外れるため、期限ちょうどの時刻にスケジュールする。
- ユーザー管理（アカウント登録）は行わず、管理者の認可は `localStorage` のトークンのみで扱う。
- `extend` 操作では `endsAt` のみを延長し、`durationMs` は最後に `set` した初期値を維持する（UI の分・秒入力欄の上書きを防ぐため）。