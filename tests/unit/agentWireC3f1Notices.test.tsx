// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn().mockResolvedValue("0.90.17") }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null), Channel: class {} }));
vi.mock("../../src/lib/forcedAutoUpdater", () => ({ runUpdateCheck: vi.fn() }));
vi.mock("../../src/lib/windowContext", () => ({ hasWindowRole: () => true, useWindowRole: () => true }));

import { AppInfoTab } from "../../src/components/settings/tabs/AppInfoTab";

// C3f1 step 10 (DESIGN-C3 §8.3): THIRD_PARTY_NOTICES.md names the code taken from T3 Code (MIT) and the
// Codex app-server schema (Apache-2.0) with their full licence texts; App Info shows the same file, which
// is bundled into the page (and so into the exe) with ?raw, as the bundled font licence already is. The
// section shows in the OFF state too, because the copied code is in the exe either way (§12 item 7).

const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name).replace(/\\/g, "/");
    if (statSync(path).isDirectory()) return name === "node_modules" || name === "target" ? [] : sources(path);
    return /\.(ts|tsx|rs|css)$/.test(name) ? [path] : [];
  });
}

const head = (path: string) => readFileSync(path, "utf8").split(/\r?\n/).slice(0, 16).join("\n");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("C3f1 step 10 carries T3 Code's MIT licence and names every file copied or ported from it", () => {
  for (const line of [
    "Copyright (c) 2026 T3 Tools Inc.",
    "The above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR",
    "https://github.com/pingdotgg/t3code",
    "8a7035ff",
  ]) expect(notices.replace(/\r\n/g, "\n")).toContain(line);
  const taken = [...sources("src"), ...sources("src-tauri/src")]
    .filter(path => /(Copied|Ported) from T3 Code/.test(head(path)));
  // Changed in C3f1 stage review F1B-10: the fade and the shine in TrialConversation.css are T3's rules
  // (index.css), so the sheet carries the mark in its head and is listed.
  expect(taken.sort()).toEqual([
    "src-tauri/src/agent_wire/streaming.rs",
    "src/components/terminal/TrialAnimatedHeight.tsx",
    "src/components/terminal/TrialConversation.css",
    "src/lib/trialObserveResize.ts",
    "src/lib/trialVisibleAnimation.ts",
  ]);
  for (const path of taken) expect(notices, path).toContain("`" + path + "`");
  const listed = [...notices.matchAll(/^- `([^`]+)` ← /gm)].map(match => match[1]!);
  expect(listed.sort()).toEqual(taken.sort());
});

// C3f1 stage review F1B-10: the table and the files agree in both directions. A file that holds T3's code
// without the mark is found by what it holds; a path the table names has to exist; and the table says what
// was taken from where (the lines of the CSS, the test of the Rust file) and what only took T3's idea.
it("C3f1 stage F1B-10 finds a port with no mark by its content, and names every source in the table", () => {
  const text = notices.replace(/\r\n/g, "\n");
  const ported: [string, RegExp][] = [
    ["src/components/terminal/TrialConversation.css", /@keyframes trial-live-shine\b/],
    ["src/components/terminal/TrialConversation.css", /@starting-style/],
    ["src-tauri/src/agent_wire/streaming.rs", /assistantStreaming\.test\.ts/],
    ["src/lib/trialVisibleAnimation.ts", /visible-animation-state/],
    ["src/components/terminal/TrialAnimatedHeight.tsx", /data-slot="trial-animated-height"/],
  ];
  for (const [path, signature] of ported) {
    expect(readFileSync(path, "utf8"), path).toMatch(signature);
    expect(head(path), `${path} holds T3's code but its head has no mark`).toMatch(/(Copied|Ported) from T3 Code/);
  }
  const line = (path: string) => text.split("\n").find(item => item.startsWith("- `" + path + "` ← "))!;
  expect(line("src/components/terminal/TrialConversation.css")).toContain("`apps/web/src/index.css`");
  expect(line("src/components/terminal/TrialConversation.css")).toMatch(/552.578/);
  expect(line("src/components/terminal/TrialConversation.css")).toMatch(/2250.2265/);
  expect(line("src-tauri/src/agent_wire/streaming.rs")).toContain("`apps/server/src/orchestration-v2/assistantStreaming.test.ts`");
  const idea = text.split("\n").find(item => item.startsWith("- T3 Code を読んで作り直した部分"))!;
  for (const path of [
    "src/lib/trialWorkLog.ts", "src/components/terminal/TrialConversation.tsx",
    "src/components/dashboard/TrialTranscript.tsx", "src/components/dashboard/TrialMarkdown.tsx",
  ]) expect(idea, path).toContain("`" + path + "`");
  // Every source path the table names exists in this tree.
  const section = text.slice(text.indexOf("## T3 Code"), text.indexOf("```text"));
  const named = [...section.matchAll(/`((?:src|src-tauri)\/[^`]+)`/g)].map(match => match[1]!);
  expect(named.length).toBeGreaterThanOrEqual(9);
  for (const path of named) expect(() => readFileSync(path, "utf8"), path).not.toThrow();
});

it("C3f1 step 10 carries the Apache licence and OpenAI's notice for the Codex schema", () => {
  const text = notices.replace(/\r\n/g, "\n");
  expect(text).toContain("Apache License\n                        Version 2.0, January 2004");
  expect(text).toContain("4. Redistribution. You may reproduce and distribute copies of the");
  expect(text).toContain("END OF TERMS AND CONDITIONS");
  expect(text).toContain("OpenAI Codex\nCopyright 2025 OpenAI");
  const licensed = sources("src-tauri/src").filter(path => /SPDX-License-Identifier: Apache-2\.0/.test(head(path)));
  // The one adapted from Tauri has its own section.
  const tauri = "src-tauri/src/commands/artifact/asset.rs";
  expect(licensed).toContain(tauri);
  const section = text.slice(text.indexOf("## Tauri (Apache License 2.0)"), text.indexOf("## tao (Apache License 2.0)"));
  expect(section).toContain("`" + tauri + "`");
  expect(section).toContain("Copyright 2019-2024 Tauri Programme within The Commons Conservancy");
  const schema = licensed.filter(path => path !== tauri);
  expect(schema.sort()).toEqual([
    "src-tauri/src/agent_wire/codex_schema.rs",
    "src-tauri/src/agent_wire/codex_schema/approval.rs",
  ]);
  expect(text).toContain("0.177.4");
  for (const path of schema) expect(text).toContain("`" + path + "`");
  // C3a step 2: the ACP port writes the schema's names (no file or type copied); its section points
  // at the one Apache text above and carries the copyright line (the original has no NOTICE).
  const acp = text.slice(text.indexOf("## Agent Client Protocol の schema"));
  expect(acp).toContain("`src-tauri/src/agent_wire/acp_port.rs`");
  expect(acp).toContain("Copyright 2025 Zed Industries, Inc. and contributors");
  expect(text.match(/END OF TERMS AND CONDITIONS/g)).toHaveLength(1);
});

it("points from the software notices to the visible font licence heading", async () => {
  await act(async () => root.render(<AppInfoTab />));
  const names = [...host.querySelectorAll(".cmux-set-name")];
  const heading = names.find(item => item.textContent === "フォントのライセンス")!.textContent;
  const software = names.find(item => item.textContent === "使っているソフトのライセンス")!;
  await act(async () => software.closest(".cmux-set-row")!.querySelector("button")!.click());
  expect(host.querySelector("pre")?.textContent).toContain(`「アプリ情報」の「${heading}」`);
});

it("C3f1 step 10 shows the notices in App Info after the fonts, bundled with ?raw", async () => {
  await act(async () => root.render(<AppInfoTab />));
  const rows = [...host.querySelectorAll(".cmux-set-row")].map(item => item.querySelector(".cmux-set-name")?.textContent);
  expect(rows.indexOf("使っているソフトのライセンス")).toBe(rows.indexOf("フォントのライセンス") + 1);
  const third = [...host.querySelectorAll(".cmux-set-row")]
    .find(item => item.textContent?.includes("使っているソフトのライセンス"))!;
  await act(async () => third.querySelector("button")!.click());
  expect(host.querySelector("pre")?.textContent).toBe(
    notices.replace("「同梱フォントのライセンス」", "「フォントのライセンス」"),
  );
  const tab = readFileSync("src/components/settings/tabs/AppInfoTab.tsx", "utf8");
  expect(tab).toMatch(/import thirdPartyNotices from "\.\.\/\.\.\/\.\.\/\.\.\/THIRD_PARTY_NOTICES\.md\?raw";/);
});
