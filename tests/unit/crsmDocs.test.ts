import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("session history documentation", () => {
  it("describes the built-in history reader on Windows and macOS", () => {
    const readme = readFileSync("README.md", "utf8");
    expect(readme).not.toMatch(/git clone.*\/crsm\.git|crsm\/target\/release|外部ツール `crsm`|crsm.*別途ビルド/);
    expect(readme).toMatch(/`Ctrl\+P`.*再開/);
    expect(readme).toMatch(/`Cmd\+P`.*再開/);
    expect(readme).toMatch(/^\| crsm-core \|.*内蔵/m);
  });

  it("explains which open conversations the history list can find", () => {
    const readme = readFileSync("README.md", "utf8");
    expect(readme).toContain("過去分も読み込んで検索");
    expect(readme).toContain("別のウィンドウ");
    expect(readme).toContain("mycmux の外で開いている会話は見分けられません");
  });

  it("does not claim Grok tabs are invisible in the palette", () => {
    const guide = readFileSync("docs/agent-integration.md", "utf8");
    expect(guide).not.toMatch(/grok タブはここでは見えない|CRSM パレットのフィルタは未対応/i);
  });

  it("explains which Grok conversations Ctrl+P can reopen", () => {
    const readme = readFileSync("README.md", "utf8");
    const palette = readme.split("### Resume パレット")[1]?.split("\n### ")[0] ?? "";
    expect(palette).toMatch(/Claude Code.*Codex.*claude-codex.*Grok Build.*一覧/);
    expect(palette).toMatch(/Grok Build.*引き継ぎ元に.*選べません/);
    expect(palette).toMatch(/アカウントを指定したタブの Codex と Grok.*出ません/);
    expect(palette).toContain("Antigravity (agy) の会話はここに出ません");
    expect(palette).not.toMatch(/Grok(?: Build)? と Antigravity .*出ません/);
  });

  it("describes full resume as continuing a copy without a second fork", () => {
    const readme = readFileSync("README.md", "utf8");
    const resume = readme.split("\n").filter(line => line.includes("「会話ごと続ける」") || line.startsWith("| 完全再開 |"));
    expect(resume.join("\n")).toMatch(/コピー.*新しい ID/);
    expect(resume.join("\n")).not.toContain("--fork-session");
  });

  it("records the upstream revision, maintainer and local differences", () => {
    const vendor = readFileSync("src-tauri/crates/crsm-core/VENDOR.md", "utf8");
    expect(vendor).toContain("b5f5be2");
    expect(vendor).toMatch(/mycmux maintains this copy/i);
    expect(vendor).not.toMatch(/byte-identical to upstream|fix it upstream and/i);
    for (const module of ["cache", "handoff", "lib", "path_norm", "sessions", "transcript"]) {
      expect(vendor).toContain(`src/${module}.rs`);
    }
  });
});
