// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(`src/components/dashboard/${file}`, "utf8");
const base = read("DashboardView.css");
const surface = read("DashboardChatSurface.css");
const conversation = read("Conversation.css");
const globals = readFileSync("src/global.css", "utf8");
let dashboard: HTMLDivElement;
let host: HTMLDivElement;
let style: HTMLStyleElement;

// jsdom does not resolve custom properties in dimensions. Resolve only the
// fixture's tokens, then let its CSS engine apply the real selectors/cascade.
function fixtureCss() {
  const tokens = new Map<string, string>();
  for (const source of [globals, surface, conversation]) postcss.parse(source).walkDecls(/^--(?:cmux|conversation|status)-/, declaration => {
    if (declaration.parent?.type === "rule" && [":root", ".cmux-dashboard-view", ".cmux-conversation"].includes(declaration.parent.selector))
      tokens.set(declaration.prop, declaration.value);
  });
  tokens.set("--cmux-read-font-size", "13px");
  const resolve = (value: string, depth = 0): string => depth > 8 ? value : value.replace(
    /var\((--[\w-]+)(?:,\s*([^()]+))?\)/g,
    (match, key: string, fallback: string) => resolve(tokens.get(key) ?? fallback ?? match, depth + 1),
  );
  return [globals, base, surface, conversation].flatMap(source => {
    const rules: string[] = [];
    postcss.parse(source).walkRules(rule => {
      if (rule.parent?.type !== "root") return;
      const copy = rule.clone();
      copy.walkDecls(declaration => { declaration.value = resolve(declaration.value); });
      rules.push(copy.toString());
    });
    return rules;
  }).join("\n");
}

beforeEach(() => {
  dashboard = document.createElement("div");
  dashboard.className = "cmux-dashboard-view";
  host = document.createElement("div");
  host.className = "cmux-dashboard-chat-column cmux-conversation";
  dashboard.append(host);
  document.body.append(dashboard);
  style = document.createElement("style");
  style.textContent = fixtureCss();
  document.head.append(style);
});
afterEach(() => { dashboard.remove(); style.remove(); });

describe("dashboard chat surface regressions", () => {
  it("F-3 sizes text actions to their content and only icon actions to a square", () => {
    host.innerHTML = '<div class="cmux-archive-actions"><button>Stop searching</button><button><svg></svg></button></div>';
    const [text, icon] = host.querySelectorAll("button");
    expect(getComputedStyle(text).width).toBe("auto");
    expect(getComputedStyle(text).height).toBe("26px");
    expect(getComputedStyle(text).paddingInline || getComputedStyle(text).padding).toContain("8px");
    expect(getComputedStyle(text).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(icon).width).toBe("26px");
    expect(getComputedStyle(icon).padding).toBe("0px");
  });

  it.each(["is-user", "is-error"])("F-4 highlights a jump to %s and restores its surface on exit", kind => {
    host.innerHTML = `<div class="cmux-dashboard-msg ${kind}"></div><div class="cmux-archive-row" data-transcript-jump-active="true"></div>`;
    const bubble = host.firstElementChild!;
    const { backgroundColor, color } = getComputedStyle(bubble);
    bubble.classList.add("is-source-highlighted");
    const highlighted = getComputedStyle(bubble);
    const archiveJump = getComputedStyle(host.lastElementChild!);
    expect(highlighted.color).toBe(color);
    expect(highlighted.backgroundColor).not.toBe(backgroundColor);
    expect(highlighted.backgroundColor).toBe(archiveJump.backgroundColor);
    expect(highlighted.boxShadow).toBe(archiveJump.boxShadow);
    expect(highlighted.boxShadow).toContain("0 0 0 5px");
    expect(highlighted.boxShadow).toContain("17%");
    expect(highlighted.outline).toBe("none");
    bubble.classList.remove("is-source-highlighted");
    expect(getComputedStyle(bubble).backgroundColor).toBe(backgroundColor);
  });

  it.each([
    ["assistant", "user", "0px"],
    ["user", "assistant", "14px"],
  ])("F-6 keeps %s after %s at either position in the virtual window", (kind, previous, top) => {
    host.innerHTML = `<div class="cmux-archive-log"><div aria-hidden="true"></div><div class="cmux-archive-row" data-kind="${kind}">row</div></div>`;
    const row = host.querySelector<HTMLElement>(".cmux-archive-row")!;
    const checkPadding = () => {
      const style = getComputedStyle(row);
      expect(style.paddingTop).toBe(top);
      expect(style.paddingLeft).toBe("0px");
      expect(style.paddingBottom).toBe("10px");
    };
    checkPadding();
    const prior = document.createElement("div");
    prior.className = "cmux-archive-row";
    prior.dataset.kind = previous;
    row.before(prior);
    checkPadding();
    expect(conversation).not.toMatch(/\+\s*\.cmux-archive-row|data-prev-kind/);
  });

  it("F-6 keeps the first user row's own padding at the start of the conversation", () => {
    host.innerHTML = '<div class="cmux-archive-row" data-kind="user">first</div>';
    expect(getComputedStyle(host.firstElementChild!).paddingTop).toBe("14px");
  });
});
