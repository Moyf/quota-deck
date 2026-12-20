# Quota Deck

[Tauri](tauri-desktop/README.md) is the Windows and macOS client. Electron is legacy.

The Electron display settings importer was intentionally removed from Tauri. No need to restore it when syncing the shared UI.

- Use synthetic data for tests and demos. Keep stored keys out of the UI and logs. Never ship local configuration, auth files, tokens, API captures or logs.
- Edit shared UI sources in `desktop/` and Tauri-specific UI in `tauri-desktop/web/`. `tauri-desktop/prepare.mjs` generates `tauri-desktop/dist/`.
- Pointer capture can drop mid-drag. Handle `pointermove`, `pointerup` and `pointercancel` on `window`. Losing capture alone does not end a drag.

## Test the affected code

| Directory | Command |
| --- | --- |
| `tauri-desktop/` (UI and bridge) | `node --test "web/*.test.cjs"` |
| `tauri-desktop/` (native code) | `node prepare.mjs` then `cargo test --locked --bin quota-deck-tauri` |
| `rust-core/` or `quota-app/` | `cargo test --locked --features providers` |
| `quota-model/` or `rust-forecast/` | `cargo test --locked` |

From the repository root, `pnpm test` runs the JavaScript tests in `test/`. Run `pnpm test:desktop` only when the change affects Electron.
