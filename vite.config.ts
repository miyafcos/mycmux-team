import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, normalizePath } from "vite";
import react from "@vitejs/plugin-react";
import { changelogSection } from "./src/lib/changelogSection";

const appSource = normalizePath(fileURLToPath(new URL("./src/", import.meta.url)));
const trackedCore = appSource + "lib/trackedTauriCore.ts";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  const host = env.TAURI_DEV_HOST;
  const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  const body = changelogSection(readFileSync(new URL("./CHANGELOG.md", import.meta.url), "utf8"), version);
  const isCmuxVariant = env.VITE_UI_VARIANT === "mycmux" || env.VITE_UI_VARIANT === "cmux";

  return {
    define: { __MYCMUX_RELEASE_NOTES__: JSON.stringify({ version, body }) },
    plugins: [{
      name: "mycmux-track-app-invokes",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === "@tauri-apps/api/core" && importer?.startsWith(appSource)
          && importer !== trackedCore) return trackedCore;
      },
    }, react()],
    clearScreen: false,
    build: {
      outDir: env.VITE_OUT_DIR || (mode === "production" && isCmuxVariant ? "dist-cmux-ui" : "dist"),
    },
    // @xterm/xterm@6.0.0 ships pre-minified ESM; esbuild's re-minification drops
    // a `let` declaration in InputHandler.requestMode (minifySyntax) and upstream
    // also reports broken closure renames (minifyIdentifiers), crashing on the
    // first DECRQM query from TUI apps in production builds only
    // (xtermjs/xterm.js#5800). Verified: with these off, DECRQM 2026 replies
    // correctly; with defaults it throws ReferenceError. Whitespace minify stays on.
    esbuild: {
      minifyIdentifiers: false,
      minifySyntax: false,
    },
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
