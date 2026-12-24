import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COMMAND_DISPLAY_KINDS,
  LAUNCH_TARGET_DISPLAY_KINDS,
  isPtyDetectableAgentKind,
  resolveDisplayAgentKind,
} from "../../src/lib/agentDisplayKind";

it("matches the PTY monitor's detectable display kinds", () => {
  const rust = readFileSync(new URL("../../src-tauri/src/pty/monitor/detection.rs", import.meta.url), "utf8");
  const typescript = readFileSync(new URL("../../src/lib/agentDisplayKind.ts", import.meta.url), "utf8");
  const rustMatch = rust.match(/impl DetectedAgentKind\s*\{\s*pub\(crate\) fn display_kind\([^)]*\)[^{]*\{\s*match self\s*\{([^}]+)\}/);
  const displayKindType = typescript.match(/export type DisplayAgentKind\s*=\s*([^;]+);/);
  expect(rustMatch).not.toBeNull();
  expect(displayKindType).not.toBeNull();

  const rustKinds = [...rustMatch![1].matchAll(/=>\s*"([^"]+)"/g)].map(([, kind]) => kind);
  const displayKinds = [...displayKindType![1].matchAll(/["']([^"']+)["']/g)].map(([, kind]) => kind);
  expect(rustKinds.length).toBeGreaterThan(0);
  expect(new Set(displayKinds.filter(isPtyDetectableAgentKind))).toEqual(new Set(rustKinds));
});

describe("resolveDisplayAgentKind", () => {
  it("maps agy commands to the Antigravity display kind", () => {
    for (const command of ["agy", "agy.exe", "C:\\tools\\agy.exe", "/usr/local/bin/agy"]) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe("antigravity");
    }
  });

  it("maps direct Claude, Codex, and Grok commands before backend metadata arrives", () => {
    for (const [command, expected] of [["claude.exe", "claude"], ["C:\\tools\\codex.exe", "codex"], ["grok.exe", "grok"]] as const) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe(expected);
    }
  });

  it("recognizes direct Hybrid shims before session metadata is available", () => {
    for (const command of ["claude-codex", "C:/tools/claude-codex.cmd", "C:/tools/claude-codex-native.exe"]) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe("claude-codex");
    }
    expect(resolveDisplayAgentKind(undefined, ["not-claude-codex.exe"])).toBeNull();
  });
  it("maps Hermes launched by its full path", () => {
    // The launchers start Hermes as %LOCALAPPDATA%/hermes/bin/hermes.exe and set
    // no agent kind, so the basename is the only thing that identifies the pane.
    for (const command of ["hermes", "hermes.exe", "C:\\Users\\me\\AppData\\Local\\hermes\\bin\\hermes.exe"]) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe("hermes");
    }
  });

  it("maps Cursor without treating the unrelated agent executable as Cursor", () => {
    for (const command of ["cursor-agent", "cursor-agent.cmd", "C:/Tools/cursor-agent.cmd", "/home/me/.local/bin/cursor-agent"]) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe("cursor");
    }
    expect(resolveDisplayAgentKind(undefined, ["powershell.exe"], "cursor")).toBe("cursor");
    expect(resolveDisplayAgentKind(undefined, ["agent.exe"])).toBeNull();
  });

  it("maps Oh My Pi by command basename and launch target", () => {
    for (const command of ["omp", "omp.exe", "C:\\Users\\me\\AppData\\Local\\omp\\omp.exe", "/usr/local/bin/omp"]) {
      expect(resolveDisplayAgentKind(undefined, [command])).toBe("omp");
    }
    expect(resolveDisplayAgentKind(undefined, ["powershell.exe"], "omp")).toBe("omp");
  });

  it("falls back to the launch target for rows the catalog gives no session kind", () => {
    // agy and Hermes are started through the launcher shell, so the PTY command
    // is powershell/bash and MYCMUX_LAUNCH_TARGET is the only identification left.
    expect(resolveDisplayAgentKind(undefined, ["powershell.exe"], "hermes")).toBe("hermes");
    expect(resolveDisplayAgentKind(undefined, ["bash"], "agy")).toBe("antigravity");
    expect(resolveDisplayAgentKind(undefined, ["bash"], "shell")).toBeNull();
    expect(resolveDisplayAgentKind(undefined, null, undefined)).toBeNull();
  });

  it("prefers the command over the launch target", () => {
    expect(resolveDisplayAgentKind(undefined, ["codex.exe"], "hermes")).toBe("codex");
  });

  it("does not infer through an environment wrapper", () => {
    expect(resolveDisplayAgentKind(undefined, ["env", "agy"])).toBeNull();
  });

  it("prefers persisted agent kinds", () => {
    for (const kind of ["claude", "codex", "claude-codex", "grok"] as const) {
      expect(resolveDisplayAgentKind(kind, ["agy"])).toBe(kind);
    }
  });

  it("returns null when neither source is recognized", () => {
    expect(resolveDisplayAgentKind(null)).toBeNull();
    expect(resolveDisplayAgentKind(undefined, null)).toBeNull();
    expect(resolveDisplayAgentKind("shell", [])).toBeNull();
    expect(resolveDisplayAgentKind("shell", ["node"])).toBeNull();
  });
});

describe("LAUNCH_TARGET_DISPLAY_KINDS", () => {
  it("declares the launcher targets that carry no session kind", () => {
    expect(LAUNCH_TARGET_DISPLAY_KINDS).toEqual({ agy: "antigravity", "agy-resume": "antigravity", hermes: "hermes", omp: "omp", cursor: "cursor" });
  });
});

describe("COMMAND_DISPLAY_KINDS", () => {
  it("declares the display-only command mapping", () => {
    expect(COMMAND_DISPLAY_KINDS).toEqual({ agy: "antigravity", claude: "claude", "claude-codex": "claude-codex", "claude-codex-native": "claude-codex", codex: "codex", grok: "grok", hermes: "hermes", omp: "omp", "cursor-agent": "cursor" });
  });
});
