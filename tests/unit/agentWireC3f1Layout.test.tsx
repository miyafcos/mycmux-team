// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { contrastRatio, mixHex } from "../../src/components/theme/colorContrast";
import { THEMES } from "../../src/components/theme/themeDefinitions";
import type { TrialItem } from "../../src/lib/agentWireConversation";
import { resolveTheme } from "../../src/lib/theme/resolveTheme";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";

// C3f1 step 6 (DESIGN-C3 §8.1, §8.2): T3's chat column (46rem), user turn (a bubble at the end, 80% wide,
// 1rem corners, .75rem inside) and Markdown values, rebuilt on --cmux-* tokens for the conversation view
// only. The shared tokens are only added to; the dashboard's Markdown is not changed.

const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8").replace(/\r\n/g, "\n");
const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
const globalCss = readFileSync("src/global.css", "utf8").replace(/\r\n/g, "\n");

function rootTokens(source: string): Map<string, string> {
  const start = source.indexOf(":root");
  const block = source.slice(start, source.indexOf("}", start));
  return new Map([...block.matchAll(/(--cmux-[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(match => [match[1]!, match[2]!.trim()]));
}

/** The declarations of the rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const blocks = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(match => match[1]!.trim() === selector);
  expect(blocks, selector).toHaveLength(1);
  return blocks[0]![2]!;
}

const message = "color-mix(in srgb, var(--cmux-text) 8%, var(--cmux-bg-solid))";
const code = "color-mix(in srgb, var(--cmux-text) 4%, var(--cmux-bg-solid))";

describe("C3f1 step 6 tokens", () => {
  // Changed in C3f1 stage review F1B-18: this test compared the shared tokens with the ones of commit
  // 617c52d4d, read from the history of the repository, which a source without .git, or a shallow clone, cannot do, and which would fail
  // a later change of the dashboard that is right. It now checks the contract values the conversation view
  // needs, in this revision alone; what changed between steps is in the audit records.
  it("holds the chat column and surfaces the conversation view stands on", () => {
    const after = rootTokens(globalCss);
    for (const name of ["--cmux-bg", "--cmux-bg-solid", "--cmux-text", "--cmux-text-secondary", "--cmux-border", "--cmux-accent"]) {
      expect(after.get(name), name).toBeTruthy();
    }
    expect(after.get("--cmux-chat-content-max-width")).toBe("46rem");
    expect(after.get("--cmux-chat-message-surface")).toBe(message);
    expect(after.get("--cmux-chat-code-surface")).toBe(code);
  });

  it("derives the surfaces again at the conversation view, where the theme's tokens are", () => {
    // A var() inside a custom property is resolved where it is declared; the theme's tokens start at the
    // element AppShell themes, below :root, so :root's copy would keep the default theme.
    const root = rule("[data-trial-conversation]");
    expect(root).toContain(`--cmux-chat-message-surface: ${message};`);
    expect(root).toContain(`--cmux-chat-code-surface: ${code};`);
  });

  it("keeps the running reply and the base of its shine at 7:1, leaving waiting and finished times secondary", () => {
    const running = plain.match(/\[data-trial-conversation\] \.trial-reply-time:has\(> \.trial-live-shine\)\s*\{([^}]*)\}/)?.[1] ?? "";
    const mix = running.match(/--trial-shine-base:\s*color-mix\(in srgb, var\(--cmux-text\) (\d+)%, var\(--cmux-text-secondary\)\)/);
    // Without a local base the moving label uses the secondary colour.
    for (const theme of THEMES) {
      const { resolved } = resolveTheme({ theme, background: DEFAULT_THEME_BACKGROUND, mediaActive: false });
      const base = mixHex(resolved.textSecondary, resolved.text, Number(mix?.[1] ?? 0) / 100);
      expect(contrastRatio(base, resolved.bgSolid), theme.id).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(resolved.text, resolved.bgSolid), theme.id).toBeGreaterThanOrEqual(7);
    }
    expect(running).toContain("color: var(--cmux-text);");
    expect(rule("[data-trial-conversation] .trial-reply-time")).toContain("color: var(--cmux-text-secondary);");
    const base = "var(--trial-shine-base, var(--cmux-text-secondary))";
    expect(rule("[data-trial-conversation] .trial-live-shine")).toContain("linear-gradient(" + base + ", " + base + ")");
  });

  it.each(THEMES.map(theme => [theme.id, theme] as const))("keeps text readable on the user turn and code in %s", (_id, theme) => {
    const { resolved } = resolveTheme({ theme, background: DEFAULT_THEME_BACKGROUND, mediaActive: false });
    const surface = (percent: number) => mixHex(resolved.bgSolid, resolved.text, percent / 100);
    expect(contrastRatio(resolved.text, surface(8))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(resolved.text, surface(4))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(resolved.textSecondary, surface(8))).toBeGreaterThanOrEqual(3);
  });
});

describe("C3f1 step 6 layout", () => {
  it("centres the conversation in a 46rem column", () => {
    const column = rule("[data-trial-conversation] .trial-conversation__scroll > *,\n[data-trial-conversation] .trial-conversation__reply");
    expect(column).toContain("max-width: var(--cmux-chat-content-max-width);");
    expect(column).toContain("margin-inline: auto;");
  });

  it("draws the user's turn as T3's bubble and names the speaker for screen readers only", () => {
    expect(rule("[data-trial-conversation] .trial-conversation__scroll article[data-trial-role=\"user\"]")).toContain("align-items: flex-end;");
    const bubble = rule("[data-trial-conversation] article[data-trial-role=\"user\"] > [data-trial-markdown]");
    for (const value of ["max-width: 80%;", "border-radius: 1rem;", "padding: .75rem;", "background: var(--cmux-chat-message-surface);"]) {
      expect(bubble).toContain(value);
    }
    expect(rule("[data-trial-conversation] .trial-role")).toContain("clip: rect(0, 0, 0, 0);");
    const row = (role: TrialItem["role"]): TrialItem => ({ id: role, position: role, sequence: role, role, title: "", text: "本文",
      details: [], complete: true, truncated: false });
    const html = renderToStaticMarkup(<TrialTranscript items={[row("user"), row("assistant")]} omitted={false} history={[]} />);
    // Changed in C3f1 stage review F1B-05: the name is a level-3 heading (T3's MessageAuthorHeading), not a <strong>.
    expect(html).toContain('<article data-trial-item="user" data-search-hit="false" data-trial-role="user"><h3 class="trial-role">あなた</h3>');
    expect(html).toContain('<article data-trial-item="assistant" data-search-hit="false" data-trial-role="assistant"><h3 class="trial-role">Codex</h3>');
  });

  it("separates rows by space, not rules", () => {
    // Changed in C3f1 stage review F1B-15: the rule of the rows is under the root of the conversation view.
    const article = rule("[data-trial-conversation] .trial-conversation__scroll article");
    expect(article).not.toContain("border");
  });
});

describe("C3f1 step 6 Markdown", () => {
  const at = (selector: string) => rule(`[data-trial-conversation] .cmux-dashboard-markdown[data-trial-markdown]${selector}`);

  it("copies T3's spacing, headings, lists, quotes, code and tables", () => {
    expect(at("")).toContain("gap: .65rem;");
    expect(at("")).toContain("line-height: 1.625;");
    expect(at(" :is(h1, h2, h3, h4, h5, h6)")).toContain("line-height: 1.3;");
    expect(at(" > :is(h1, h2, h3, h4, h5, h6):not(:first-child)")).toContain("margin-top: .6rem;");
    expect(at(" .cmux-dashboard-markdown-list")).toContain("padding-inline-start: 1.25rem;");
    expect(at(" .cmux-dashboard-markdown-list")).toContain("gap: .25rem;");
    expect(at(" ol ol")).toContain("list-style-type: lower-alpha;");
    expect(at(" ol ol ol")).toContain("list-style-type: lower-roman;");
    expect(at(" .cmux-dashboard-markdown-quote")).toContain("border-inline-start: 2px solid color-mix(in srgb, currentcolor 35%, transparent);");
    expect(at(" .cmux-dashboard-markdown-inline-code")).toContain("background: color-mix(in srgb, var(--cmux-text) 10%, transparent);");
    expect(at(" .cmux-dashboard-markdown-code")).toContain("padding: .8rem .9rem;");
    expect(at(" .cmux-dashboard-markdown-code")).toContain("background: var(--cmux-chat-code-surface);");
    expect(at(" .cmux-dashboard-markdown-table :is(th, td)")).toContain("padding: .45rem .75rem;");
    expect(at(" .cmux-dashboard-markdown-table :is(th, td)")).not.toContain("text-align");
  });

  it("outranks the dashboard's Markdown rules and stays inside the conversation view", () => {
    // The dashboard's strongest Markdown rules are two classes deep (.cmux-dashboard-view .cmux-dashboard-markdown…);
    // every trial Markdown rule is three deep at least, so the order of the style sheets does not matter.
    const selectors = [...plain.matchAll(/([^{}]+)\{/g)].flatMap(match => match[1]!.split(","))
      .map(selector => selector.trim()).filter(selector => selector.includes("data-trial-markdown") && !selector.startsWith("@"));
    expect(selectors.length).toBeGreaterThan(15);
    for (const selector of selectors) {
      expect(selector.startsWith("[data-trial-conversation] "), selector).toBe(true);
      const classes = (selector.match(/\.[a-z-]+|\[[^\]]+\]|:not\(/g) ?? []).length;
      expect(classes, selector).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps the conversation view out of the dashboard's Markdown style sheets", () => {
    // Changed in C3f1 stage review F1B-18: this compared the two sheets with the same commit's. The sheets
    // are now checked as they are: they name nothing of the conversation view (every rule for it is in
    // TrialConversation.css under its root), and agentWireC3f1R1Style draws one sample at both entrances.
    for (const file of ["src/components/dashboard/MarkdownView.css", "src/components/dashboard/DashboardChatSurface.css"]) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/data-trial|trial-/);
    }
  });
});
