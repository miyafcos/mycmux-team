import { readFileSync } from "node:fs";
import postcss from "postcss";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(`src/components/${path}`, "utf8");
const conversation = postcss.parse(read("dashboard/Conversation.css"));
const rules: postcss.Rule[] = [];
conversation.walkRules(rule => {
  // The steps of a keyframe animation are not DOM selectors.
  if (rule.parent?.type === "atrule" && rule.parent.name === "keyframes") return;
  rules.push(rule);
});

describe("shared conversation styles", () => {
  it("scopes every selector to the conversation, including container and media overrides", () => {
    const selectors = rules.flatMap(rule => rule.selectors);
    expect(selectors).toContain(".cmux-conversation");
    expect(selectors.filter(selector => !/^\.cmux-conversation(?![\w-])/.test(selector))).toEqual([]);
  });

  it("aligns a standalone work line with the composer without doubling transcript gutters", () => {
    const standalone = ".cmux-conversation .cmux-dashboard-chat-column-body > .cmux-conversation-tail";
    const composer = ".cmux-conversation > div.cmux-dashboard-composer";
    const gutter = rules.find(rule => rule.selectors.includes(composer) && rule.toString().includes("var(--cmux-chat-gutter)"));
    expect(gutter?.selectors).toContain(standalone);
    expect(gutter?.selectors).not.toContain(".cmux-conversation .cmux-conversation-tail");
  });

  it("keeps vertical spacing inside measured archive rows", () => {
    const rows = rules.filter(rule => rule.selectors.some(selector => /\.cmux-archive-row(?![\w-])[^\s>+~]*$/.test(selector)));
    expect(rows.flatMap(rule => rule.selectors)).toContain(".cmux-conversation .cmux-archive-row");
    for (const row of rows) {
      row.walkDecls(decl => {
        expect(decl.prop, row.selector).not.toMatch(/^margin(?:-top|-bottom|-block(?:-start|-end)?)?$/);
      });
    }
  });

  it("uses only theme variables and color mixes for conversation colors", () => {
    conversation.walkDecls(decl => {
      const { prop, value } = decl;
      expect(value, prop).not.toMatch(/#|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/i);
      if (!/(?:^|-)color$|^(?:background|border(?:-left|-right|-top|-bottom)?|outline|fill|stroke|box-shadow|text-shadow)$|^--conversation-/.test(prop)) return;

      // Leave inherited colors, border styles and shadow lengths out of the palette.
      const media = decl.parent?.parent;
      const forced = media?.type === "atrule" && media.name === "media" && media.params === "(forced-colors: active)";
      const remaining = value
        .replace(/var\(\s*--(?:cmux|status|conversation)-[\w-]+/g, "(")
        .replace(/color-mix\(\s*in\s+srgb\s*,/gi, "(")
        .replace(/\b(?:inherit|currentColor|transparent|none|solid)\b/gi, "")
        .replace(/-?[\d.]+(?:px|em|%)?/g, "")
        .replace(/[(),\s]/g, "");
      expect(remaining, decl.toString()).toMatch(forced ? /^(?:CanvasText)?$/ : /^$/);
    });
  });

  it("keeps row, message and markdown rules out of the old surface stylesheets", () => {
    for (const path of ["dashboard/DashboardChatSurface.css", "dashboard/DashboardA.css", "terminal/AgentTabConversation.css"]) {
      postcss.parse(read(path)).walkRules(rule => {
        expect(rule.selector, path).not.toMatch(/\.cmux-(?:archive-row|dashboard-msg|dashboard-markdown)(?![\w-])/);
      });
    }
  });

  it("loads the shared stylesheet from both transcript components", () => {
    for (const component of ["ArchiveTranscript", "ChatTranscript"]) {
      expect(read(`dashboard/${component}.tsx`), component).toMatch(/^import\s+["']\.\/Conversation\.css["'];?$/m);
    }
  });
});
