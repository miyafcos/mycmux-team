# Build & Development

## Commands

| Command | What it does |
|---------|-------------|
| `npm run tauri dev` | Start Vite dev server + Tauri native window with hot reload |
| `npm run tauri build` | Production build: `tsc && vite build` then `cargo build --release` |
| `npm run dev` | Vite only (no Tauri window) — used by Tauri's `beforeDevCommand` |
| `npm run build` | `tsc && vite build` — used by Tauri's `beforeBuildCommand` |

## Vite Config (`vite.config.ts`)

```typescript
{
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: process.env.TAURI_DEV_HOST || false,
    hmr: { protocol: "ws", host: TAURI_DEV_HOST, port: 1421 },
    watch: { ignored: ["**/src-tauri/**"] },
  },
}
```

- Port `1420` is fixed (Tauri expects it)
- HMR port `1421` for remote dev hosts
- `src-tauri/` is ignored by file watcher (Cargo handles Rust rebuilds)

## Tauri Config (`tauri.conf.json`)

```json
{
  "productName": "ptrterminal",
  "identifier": "com.ptrterminal.app",
  "build": {
    "frontendDist": "../dist",
    "devUrl": "http://localhost:1420"
  },
  "app": {
    "windows": [{
      "title": "ptrterminal",
      "width": 1200,
      "height": 800,
      "decorations": false
    }],
    "security": { "csp": null }
  }
}
```

Key decisions:
- **`decorations: false`**: Custom title bar (TitleBar.tsx) replaces OS chrome
- **`csp: null`**: No Content Security Policy (allows iframe loading)
- **Default window**: 1200×800, resizable, not fullscreen

## Environment Variables

| Variable | Purpose | Set by |
|----------|---------|--------|
| `TAURI_DEV_HOST` | Remote dev host for HMR | User (optional) |
| `SHELL` | User's default shell (used in terminal config) | OS |
| `HOME` | Home directory for config detection | OS |
| `CARGO_PKG_VERSION` | Passed as `TERM_PROGRAM_VERSION` to PTY | Cargo build |

## Build Artifacts

```
dist/                    — Vite output (JS/CSS/HTML)
src-tauri/target/
  debug/ptrterminal      — Dev build binary
  release/ptrterminal    — Release binary
  release/bundle/        — Platform-specific bundles (.deb, .AppImage, etc.)
```

## Dev Workflow

1. `npm run tauri dev` — starts both Vite and Tauri
2. Frontend changes → Vite HMR (instant)
3. Rust changes → Cargo rebuilds, Tauri restarts native process
4. Debug builds open DevTools automatically unless a test profile is active.

### Windows UI preview

Use a trusted worktree with dependencies already prepared. For a demo, use
a separate worktree containing the reviewed commits. Keep other edits out of
that tree while someone is using it. Use disposable input, since Vite can
reload the entire page. Keep the normal app open.

```powershell
.\scripts\dev-preview.ps1 -Worktree 'D:\demo tree' -Build
.\scripts\dev-preview.ps1 -Worktree 'D:\demo tree'
```

The first command prepares one debug executable in
`%LOCALAPPDATA%\mycmux-dev-preview\target`. It needs 8 GiB free and reports
elapsed seconds, minimum free physical memory and target size. Start from
a clean, committed `src-tauri`, including generated permissions and schemas.
Run the second command for each preview. It compares that directory with
the recorded build commit, starts only the tree's Vite on localhost:1420
and opens the executable through the `dev-preview` test profile. Rebuild
only after backend changes. Never distribute this executable.

Leave the first preview open for at least 15 seconds, then close it normally.
That run starts with 8 GiB free and records the observed drop in free memory
plus 1 GiB in `startup-mib.txt` under the preview target for subsequent runs.
Only one preview may run at a time. Keep PowerShell open until the last app
window closes so it can stop its own Vite process. The profile keeps its
layout and WebView2 data. CLI programs may still use real accounts.

For the Windows release check, use the signed executable built by Tauri
and an unused PNG filename. Run once on an interactive desktop with port
1420 free. The check uses a fresh test profile and both loopback addresses.

```powershell
.\tests\check-embedded-ui.ps1 -ExePath 'D:\build\mycmux.exe' -EvidencePath 'D:\checks\embedded.png'
```

Require a successful exit, no localhost connection and a PNG showing the
mycmux interface without `MYCMUX_LOCALHOST_MARKER`. A blank capture fails.

## Cargo Build Config

```toml
[lib]
name = "ptrterminal_lib"
crate-type = ["lib", "cdylib", "staticlib"]
```

- `cdylib` + `staticlib`: Required by Tauri for platform linking
- Build deps: `tauri-build = "2"`
