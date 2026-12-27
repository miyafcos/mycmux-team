import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import postcss from "postcss";

const read = (name: string) => readFileSync(new URL(`../../src/components/dashboard/${name}`, import.meta.url), "utf8");
const surface = read("DashboardChatSurface.css");
const conversation = read("Conversation.css");

describe("dashboard chat surface boundary", () => {
  it("P-8 redeclares only theme-derived aliases on the dashboard root", () => {
    const root = postcss.parse(surface).nodes.find(node => node.type === "rule" && node.selector === ".cmux-dashboard-view");
    expect(root?.type).toBe("rule");
    if(root?.type !== "rule") return;
    expect(root.nodes.filter(node => node.type === "decl").map(node => node.type === "decl" ? node.prop : "")).toEqual([
      "--cmux-chat-meta-size", "--cmux-chat-code-size", "--cmux-chat-column-color",
    ]);
    const scope = postcss.parse(conversation).nodes.find(node => node.type === "rule" && node.selector === ".cmux-conversation");
    expect(scope?.toString()).toContain("--cmux-chat-lane: calc(68 * var(--cmux-read-font-size))");
    expect(scope?.toString()).toContain("--cmux-read-font-size: var(--cmux-chat-text-size, calc(var(--cmux-font-size-md) * 1.1))");
    expect(surface).not.toContain("--cmux-chat-space-9");
    const globals = readFileSync("src/global.css", "utf8");
    expect(globals).toContain("--cmux-chat-status-height: 18px");
  });

  it("scopes every visual rule to the dashboard", () => {
    const selectors: string[] = [];
    postcss.parse(surface).walkRules((rule) => { selectors.push(...rule.selectors); });
    expect(selectors.length).toBeGreaterThan(20);
    expect(selectors.filter((selector) => selector !== ".cmux-dashboard-view" && !selector.startsWith(".cmux-dashboard-view "))).toEqual([]);
  });

  it("keeps archive positioning immediate and disables replayed message entrances", () => {
    for (const sheet of [surface, conversation]) {
      expect(sheet).not.toMatch(/scroll-behavior\s*:\s*smooth/);
      expect(sheet).toContain("prefers-reduced-motion: reduce");
    }
    const message = postcss.parse(conversation).nodes.find(node => node.type === "rule" && node.selector === ".cmux-conversation .cmux-dashboard-msg");
    expect(message?.toString()).toContain("animation: none");
  });

  it("uses the reading face for chat, monospace for code, and a static work line with reduced motion", () => {
    const rules = new Map<string, string>();
    postcss.parse(conversation).walkRules(rule => {
      const parent = rule.parent;
      const reduced = parent?.type === "atrule" && parent.params === "(prefers-reduced-motion: reduce)";
      for (const selector of rule.selectors) {
        const key = (reduced ? "reduced " : "") + selector;
        rules.set(key, (rules.get(key) ?? "") + rule.toString());
      }
    });
    for (const part of ["archive-log", "dashboard-chat", "dashboard-msg", "dashboard-thinking"]) {
      const body = rules.get(".cmux-conversation .cmux-" + part);
      expect(body).toContain("font-family: var(--cmux-font-read)");
      expect(body).toContain("font-size: var(--cmux-read-font-size)");
    }
    for (const part of ["code", "inline-code"]) {
      expect(rules.get(".cmux-conversation .cmux-dashboard-markdown-" + part)).toContain("font-family: var(--cmux-font-mono)");
    }
    expect(rules.get(".cmux-conversation .cmux-dashboard-thinking > span")).toContain("display: none");
    expect(rules.get("reduced .cmux-conversation .cmux-turn-line .cmux-turn-toggle svg.lucide")).toContain("transition: none");
  });

  it("keeps the local typography and geometry tokens free of self references", () => {
    for (const sheet of [surface, conversation]) postcss.parse(sheet).walkDecls((declaration) => {
      if (!declaration.prop.startsWith("--")) return;
      expect(declaration.value, declaration.prop).not.toMatch(new RegExp(`var\\(\\s*${declaration.prop}\\s*[,)]`));
    });
  });
});
