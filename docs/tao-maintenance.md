# tao Vendor Maintenance

mycmux ships its own copy of `tao 0.35.3` under `src-tauri/vendor/tao-0.35.3/` (referenced from `src-tauri/Cargo.toml` via a path patch). This note explains why, when to drop the copy, and how to check it.

## Why we vendor it

- On Windows, `tao 0.35.3` calls `PeekMessageW` while it holds input state locks. A focus message delivered inside that call re-enters the window procedure, and the UI thread then waits for its own lock forever ([tao#1379](https://github.com/tauri-apps/tao/issues/1379)).
- The same version can stall the UI thread for seconds while it waits in `recv()` for a user event that has not arrived yet.
- `tauri 2.11` accepts only `tao 0.35`, so the fixes are backported without changing the version.

## Base and source

- crates.io package `tao 0.35.3` (`https://crates.io/api/v1/crates/tao/0.35.3/download`)
- Registry checksum: `d1c93047acf68669466a34690ac58cca7010bd1b201e1ec86f1fd0a75d3dd4a9`
- Upstream commit recorded in `.cargo_vcs_info.json`: `5a14e624c81b7a799728129417e9218be25f17d9`
- Copied unchanged except for cargo's `.cargo-ok` marker. License: Apache-2.0 (`LICENSE`, `LICENSE.spdx`).

## Known patch points

All paths are under `src/platform_impl/windows/`. The upstream `.changes/` entries are omitted.

| Upstream PR | Files | Fix |
|------|-------|--------|
| [tao#1215](https://github.com/tauri-apps/tao/pull/1215) | `event_loop.rs`, `keyboard.rs`, `keyboard_layout.rs`, `minimal_ime.rs` | Read the next key message before taking `KEY_EVENT_BUILDERS`, `LAYOUT_CACHE` or `window_state`. Applied as is. |
| [tao#1394](https://github.com/tauri-apps/tao/pull/1394) | `event_loop.rs` | Queue the user event before `PostMessageW` and drain with `try_recv`. One rename for 0.35.3: upstream `userdata` is `subclass_input`. |
| none (mycmux only) | `event_loop/runner.rs` | Ignore window messages that arrive after `WM_ENDSESSION` destroyed the loop. Without this, a Windows restart ends the app with `cannot move state from Destroyed`. |

## When to remove the copy

Remove it once `tauri` moves to a `tao` release that contains **both** upstream fixes. #1215 first shipped in `0.36.0` and #1394 in `0.38.0`, so a `tao 0.37` upgrade still needs #1394. Check first whether that release still panics on a message after `WM_ENDSESSION`.

1. Delete the `tao` line in `[patch.crates-io]` and the `src-tauri/vendor/tao-0.35.3/` directory, then update `Cargo.lock` with the `tauri` upgrade.
2. Delete this note.

While the copy stays, any dependency change that moves `tao` off `0.35.3` makes Cargo ignore the patch with a "was not used" warning. Do not let that pass unnoticed: the app would then build from the registry copy.

## How to verify

1. Compare with the registry copy (`--strip-trailing-cr` because a Windows checkout may convert line endings):
   ```bash
   diff -r --strip-trailing-cr "$CARGO_HOME"/registry/src/index.crates.io-*/tao-0.35.3 src-tauri/vendor/tao-0.35.3
   ```
   Expected: `.cargo-ok` only in the registry, and differences in the five files listed above. Each changed line must come from one of the two PRs or from the mycmux row, except the first line of each file, which marks it as modified (Apache-2.0 section 4b).
2. Confirm that the lock entry for `tao` in `src-tauri/Cargo.lock` has no `source` or `checksum`.
3. Build and test:
   ```powershell
   cargo check --manifest-path src-tauri\Cargo.toml
   cargo test  --manifest-path src-tauri\Cargo.toml --lib
   ```
4. Smoke test on Windows: Japanese IME commit, a surrogate-pair character, AltGr on a layout that has it, a held key, and switching windows while typing. Sign out of Windows with two windows open: `diag.log` gets no `[panic]` line.
