import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(`src/components/dashboard/${name}`, "utf8");
const css = postcss.parse(read("Conversation.css"));
const narrow = css.nodes.find((node): node is postcss.AtRule => node.type === "atrule" && node.name === "container"
  && node.params === "conversation (max-width: 260px)");
const wideRules = css.nodes.filter((node): node is postcss.Rule => node.type === "rule");
const narrowRules = () => {
  expect(narrow, "the shared narrow layout must stop at a content width of 260px").toBeDefined();
  return narrow!.nodes.filter((node): node is postcss.Rule => node.type === "rule");
};
const ruleFor = (rules: postcss.Rule[], selector: string) => {
  const matches = rules.filter(rule => rule.selectors.includes(`.cmux-conversation ${selector}`));
  expect(matches, selector).toHaveLength(1);
  return matches[0]!;
};
const narrowLogs = () => ruleFor(narrowRules(), ":is(.cmux-archive-log, .cmux-dashboard-chat, .cmux-conversation-ask)");
const declarations = (rule: postcss.Rule) => Object.fromEntries(rule.nodes
  .filter((node): node is postcss.Declaration => node.type === "decl")
  .map(node => [node.prop, node.value]));

describe("N19 narrow conversation columns", () => {
  it("uses a column container without changing the number or width of columns", () => {
    const dashboard = read("DashboardChatSurface.css");
    expect(dashboard).toMatch(/\.cmux-dashboard-chat-column\s*\{\s*container: dashboard-chat conversation \/ inline-size;/);
    const tab = readFileSync("src/components/terminal/AgentTabConversation.css", "utf8");
    expect(tab).toContain("container: agent-conversation conversation / inline-size");
    for (const rule of narrowRules()) rule.walkDecls(declaration => {
      expect(["flex-basis", "min-width", "font-size", "width"]).not.toContain(declaration.prop);
    });
  });

  it("accounts for the non-last column border at the shared 260px content boundary", () => {
    const view = read("DashboardView.css");
    expect(view).toMatch(/\.cmux-dashboard-chat-column\s*\{[^}]*border-right: 1px/);
    expect(view).toMatch(/\.cmux-dashboard-chat-column:last-child\s*\{[^}]*border-right: 0/);
    const cutoff = Number(narrow!.params.match(/max-width: ([\d.]+)px/)![1]);
    const widths = [260, 260.5, 261, 261.5];
    expect(widths.map(width => width - 1 <= cutoff)).toEqual([true, true, true, false]);
    expect(widths.map(width => width <= cutoff)).toEqual([true, false, false, false]);
  });

  it("gives live and archive transcripts, questions and the composer the same narrow 4px inset", () => {
    const rule = narrowLogs();
    expect(rule.selectors).toContain(".cmux-conversation > div.cmux-dashboard-composer");
    expect(declarations(rule)["padding-inline"]).toBe("4px");
    expect(declarations(ruleFor(narrowRules(), ".cmux-dashboard-msg.is-user"))["max-width"]).toBe("100%");
    expect(declarations(ruleFor(narrowRules(), ".cmux-own"))["flex-direction"]).toBe("column-reverse");
  });

  it("reserves only the right scrollbar gutter in narrow transcripts", () => {
    expect(declarations(narrowLogs())["scrollbar-gutter"]).toBe("stable");
    for (const selector of [".cmux-archive-log", ".cmux-dashboard-chat"]) {
      expect(declarations(ruleFor(wideRules, selector))["scrollbar-gutter"]).toBe("stable both-edges");
    }
  });

  it("keeps ordinary and nested lists at 1.4em and checklists flush at all widths", () => {
    const list = ".cmux-dashboard-markdown-list";
    expect(declarations(ruleFor(wideRules, list))["padding-left"]).toBe("1.4em");
    expect(declarations(ruleFor(wideRules, `${list} ${list}`))).toEqual({ "margin-top": ".3em" });
    expect(declarations(ruleFor(wideRules, `${list}.is-checklist`))["padding-left"]).toBe("0");
    expect(narrowRules().filter(rule => rule.selector.includes(list))).toEqual([]);
  });

  it("retains wide reading insets and reduces report indentation on narrow columns", () => {
    const root = wideRules.find(rule => rule.selector === ".cmux-conversation")!;
    expect(declarations(root)["--cmux-chat-gutter"]).toBe("10px");
    for (const selector of [".cmux-archive-log", ".cmux-dashboard-chat"]) {
      expect(declarations(ruleFor(wideRules, selector)).padding).toBe("8px var(--cmux-chat-gutter) 6px");
    }
    const report = ".cmux-archive-row[data-step] > .cmux-dashboard-msg.is-agent";
    expect(declarations(ruleFor(wideRules, report))["padding-left"]).toBe("24px");
    expect(declarations(ruleFor(narrowRules(), report))["padding-left"]).toBe("10px");
  });
});
