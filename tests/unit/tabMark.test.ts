import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AgentKindIcon } from "../../src/components/icons/AgentIcons";
import { launchItems } from "../../src/components/workspace/launcherModel";
import { resolveTabMark, tabMarkColor, WEB_PRESET_MARKS } from "../../src/lib/tabMark";
import type { PaneTab } from "../../src/types";

function webTab(presetId?: string): PaneTab {
  return { id: "t1", sessionId: "s1", agentId: "a1", type: "web", presetId };
}

describe("resolveTabMark", () => {
  it("draws claude-codex with the Claude shape and Codex blue", () => {
    const claudeMarkup = renderToStaticMarkup(createElement(AgentKindIcon, { kind: "claude", chip: false }));
    const hybridMarkup = renderToStaticMarkup(createElement(AgentKindIcon, { kind: "claude-codex", chip: false }));
    expect(hybridMarkup.match(/<path[^>]*>/)?.[0]).toBe(
      claudeMarkup.match(/<path[^>]*>/)?.[0]?.replace("#d97757", "#7a9dff"),
    );
    expect(hybridMarkup.match(/<svg/g)).toHaveLength(1);
    expect(tabMarkColor("claude-codex")).toEqual(tabMarkColor("codex"));
    const chipMarkup = renderToStaticMarkup(createElement(AgentKindIcon, { kind: "claude-codex" }));
    expect(chipMarkup).toContain("rgba(122,157,255,.10)");
    expect(chipMarkup).toContain("rgba(122,157,255,.30)");
  });

  it("gives a web tab the same mark its launcher row draws", () => {
    const items = launchItems();
    for (const presetId of Object.keys(WEB_PRESET_MARKS)) {
      const row = items.find((item) => item.target === `web-${presetId}`);
      expect(row, `no launcher row for ${presetId}`).toBeDefined();
      const mark = resolveTabMark(webTab(presetId));
      expect(mark?.icon ?? mark?.kind, presetId).toBe(row?.iconKind);
    }
  });

  it("draws each vendor's own mark instead of a sibling product's", () => {
    const draw = (kind: string) => renderToStaticMarkup(createElement(AgentKindIcon, { kind, chip: false }))
      .match(/ d="[^"]*"/g);
    const icons = Object.fromEntries(launchItems().map((item) => [item.target, item.iconKind]));
    // The start of each vendor's path in the icon set the marks are taken from.
    expect(draw(icons["web-chatgpt"])?.[0]).toMatch(/^ d="M9\.205 8\.658v-2\.26c0-\.19\.072-\.333/);
    expect(draw(icons["web-dots"])).toEqual(draw(icons["web-chatgpt"]));
    expect(draw(icons["web-claude"])?.[0]).toMatch(/^ d="M4\.709 15\.955l4\.72-2\.647\.08-\.23/);
    expect(draw(icons["web-notebooklm"])?.[0]).toMatch(/^ d="M11\.999 3\.14C5\.372/);
  });

  it("keeps a web tab in its family and labels it by its vendor", () => {
    // A ChatGPT tab is grouped and coloured with Codex; the badge must still say ChatGPT.
    expect(resolveTabMark(webTab("chatgpt"))).toMatchObject({ kind: "codex", label: "ChatGPT" });
    expect(resolveTabMark(webTab("notebooklm"))?.label).toBe("NotebookLM");
  });

  it("falls back to the globe for a preset it does not know", () => {
    expect(resolveTabMark(webTab("unreleased-service"))?.kind).toBe("browser");
    expect(resolveTabMark(webTab(undefined))?.kind).toBe("browser");
  });

  it("draws a mark for every web preset", () => {
    for (const [presetId, mark] of Object.entries(WEB_PRESET_MARKS)) {
      const markup = renderToStaticMarkup(createElement(AgentKindIcon, { kind: mark.icon ?? mark.kind, chip: false }));
      expect(markup, `${presetId} draws nothing`).toContain("<svg");
    }
  });

  it("carries a colour for every mark, so the tab never falls back to a bare chip", () => {
    for (const mark of Object.values(WEB_PRESET_MARKS)) {
      expect(tabMarkColor(mark.kind).fg, mark.label).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("keeps resolving agent tabs the way the tab bar always did", () => {
    const tab: PaneTab = { id: "t1", sessionId: "s1", agentId: "a1", agentKind: "claude" };
    expect(resolveTabMark(tab)).toMatchObject({ kind: "claude", label: "Claude Code" });
    // Live metadata outranks the persisted field.
    expect(resolveTabMark(tab, "codex")?.kind).toBe("codex");
    expect(resolveTabMark({ id: "t2", sessionId: "s2", agentId: "a2", commandArgv: ["agy"] })?.kind)
      .toBe("antigravity");
    expect(resolveTabMark({ id: "t3", sessionId: "s3", agentId: "a3" })).toBeNull();
  });
});
