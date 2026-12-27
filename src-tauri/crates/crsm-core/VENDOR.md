# crsm-core (vendored)

mycmux maintains this copy of `crsm-core` in this repository. Make changes
here and keep the differences below up to date. Replacing the directory
with a new upstream checkout would discard the local changes.

The launcher and the resume palette use the library directly. This also
works when macOS starts the app with a minimal `PATH`.

| | |
|---|---|
| Upstream | `https://github.com/miyafcos/crsm` |
| Crate | `crates/crsm-core` |
| Commit | `b5f5be2` ("fix(list): hide headless exec and handoff sessions from the default list") |
| Imported | 2026-09-17 |
| Licence | MIT (declared in the crate manifest), authored by miyafcos — the same author as mycmux |

## Local modifications

- `Cargo.toml` sets the edition, license and version locally and relaxes
  exact dependency pins so the crate can share the app's lockfile.
- `src/sessions.rs` puts the CLI refresh process and its Windows handle
  setup behind the disabled-by-default `spawn-refresh` feature. Otherwise
  refreshing would relaunch mycmux. The app uses `load_cached_sessions`
  and `CACHE_FRESH_TTL_SECS` to coordinate refreshes in process. A scan
  records file stamps before reading and reuses Claude transcripts across
  the index and project directories. For Claude and claude-codex, UUID
  transcript names identify copied sessions on fresh scans and cache hits.
  The host can scan an explicit home with `list_all_sessions_in` and reuse
  `is_auto_injection` when filtering other providers. Claude previews leave
  out commands that Claude Code ran itself, so a title starts with a request.
- `src/cache.rs` keeps the original Claude index previews and the live
  entries hidden by the index so a change to either can update the list.
  File stamps include subsecond times and file identity where available.
  Older stamps still match by size and millisecond time.
- `src/transcript.rs` adds an optional reader so the host can measure
  transcript I/O. `src/lib.rs` exports `set_transcript_reader`.
  `src/sessions.rs` and `src/handoff.rs` use this reader, which defaults
  to opening the file directly.
- `src/path_norm.rs` uses an anonymous example in the Windows path test.

The standalone crsm CLI and mycmux share the schema 7 `sessions.json`
cache. The app's `src-tauri/src/session_list/` module keeps its fast
list cache separate so either program can still read the shared file.
