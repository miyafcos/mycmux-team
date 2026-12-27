// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TrialMarkdown } from "../../src/components/dashboard/TrialMarkdown";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { buildThemeVars } from "../../src/components/layout/themeVars";
import { contrastRatio, mixHex } from "../../src/components/theme/colorContrast";
import { THEMES } from "../../src/components/theme/themeDefinitions";
import { TrialAnimatedHeight } from "../../src/components/terminal/TrialAnimatedHeight";
import type { TrialItem } from "../../src/lib/agentWireConversation";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import type { UiDensity } from "../../src/stores/themeStore";

// C3f1 stage review, round 1, screen 2: F1B-02, F1B-03, F1B-04, F1B-05, F1B-06, F1B-15, F1B-18 and the
// focus ring of the question heading (F1A-18). The style sheets are read, the sample is drawn, and the
// values that reach each element are worked out by a small cascade (selector match, specificity, order,
// custom properties, em / rem), so the answer is what the reader gets and not how a rule is spelled.

// ---------------------------------------------------------------- sheets

type Rule = { selector: string; decls: [string, string, boolean][]; media: string[]; starting: boolean; order: number };

function branches(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index];
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(selector.slice(from, index).trim());
      from = index + 1;
    }
  }
  return [...parts, selector.slice(from).trim()].filter(Boolean);
}

// `deep`: also go into @supports, @layer and @container blocks, for the check of where the rules are (F1B2-09). The
// cascade does not: it is told nothing of what those conditions hold. A rule that holds rules (CSS nesting) is read as
// the rules it makes: `& + .x` inside `[data-trial-conversation] { }` is `[data-trial-conversation] + .x`, and a nested
// rule without `&` is a descendant. A statement such as `@layer base;` ends at its semicolon and is not the head of the
// rule after it (C3f1 stage review, round 3, F1B3-08).
function parseSheet(css: string, base: number, deep = false): Rule[] {
  const rules: Rule[] = [];
  let order = base;
  const blockEnd = (text: string, open: number) => {
    let depth = 1;
    let end = open + 1;
    while (end < text.length && depth) {
      if (text[end] === "{") depth += 1;
      else if (text[end] === "}") depth -= 1;
      end += 1;
    }
    return end;
  };
  // A rule's body: its own declarations, and the rules nested in it with their heads.
  const split = (inner: string) => {
    let own = "";
    const nested: { head: string; body: string }[] = [];
    let from = 0;
    for (let open = inner.indexOf("{"); open >= 0; open = inner.indexOf("{", from)) {
      const end = blockEnd(inner, open);
      const before = inner.slice(from, open);
      const cut = before.lastIndexOf(";");
      own += before.slice(0, cut + 1);
      nested.push({ head: before.slice(cut + 1).trim(), body: inner.slice(open + 1, end - 1) });
      from = end;
    }
    return { own: own + inner.slice(from), nested };
  };
  const joined = (outer: string, inner: string) => branches(outer).flatMap(parent => branches(inner)
    .map(child => child.includes("&") ? child.replaceAll("&", parent) : `${parent} ${child}`)).join(", ");
  const addRule = (selector: string, inner: string, media: string[], starting: boolean) => {
    const { own, nested } = split(inner);
    const decls: [string, string, boolean][] = [];
    for (const [, name, raw] of own.matchAll(/(--[\w-]+|[a-z-]+)\s*:\s*([^;]+)(?:;|$)/g)) {
      const important = /!important\s*$/.test(raw!);
      decls.push([name!, raw!.replace(/!important\s*$/, "").trim(), important]);
    }
    rules.push({ selector, decls, media, starting, order: order++ });
    for (const { head, body } of nested) {
      if (head.startsWith("@media")) addRule(selector, body, [...media, head.slice(6).trim()], starting);
      else if (head.startsWith("@starting-style")) addRule(selector, body, media, true);
      else if (!head.startsWith("@")) addRule(joined(selector, head), body, media, starting);
    }
  };
  const walk = (text: string, media: string[], starting: boolean) => {
    let from = 0;
    while (from < text.length) {
      const open = text.indexOf("{", from);
      const semicolon = text.indexOf(";", from);
      // A statement (`@layer base;`, `@import ...;`) ends before the next block: it is not the head of that block.
      if (semicolon >= 0 && (open < 0 || semicolon < open)) {
        from = semicolon + 1;
        continue;
      }
      if (open < 0) break;
      const end = blockEnd(text, open);
      const head = text.slice(from, open).trim();
      const inner = text.slice(open + 1, end - 1);
      if (head.startsWith("@media")) walk(inner, [...media, head.slice(6).trim()], starting);
      else if (head.startsWith("@starting-style")) walk(inner, media, true);
      else if (deep && /^@(supports|layer|container)\b/.test(head)) walk(inner, media, starting);
      else if (!head.startsWith("@")) addRule(head, inner, media, starting);
      from = end;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""), [], false);
  return rules;
}

function cssFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? cssFiles(join(directory, entry.name)) : entry.name.endsWith(".css") ? [join(directory, entry.name).replace(/\\/g, "/")] : []);
}

const TRIAL_CSS = "src/components/terminal/TrialConversation.css";
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const trialCss = read(TRIAL_CSS);
// The sheets that can reach the conversation view: the app's global one, the dashboard's and the terminal's.
const others = ["src/global.css", ...cssFiles("src/components/dashboard"), ...cssFiles("src/components/terminal")]
  .filter(path => path !== TRIAL_CSS);
const otherRules = others.flatMap((path, index) => parseSheet(read(path), index * 100000));
const trialRules = parseSheet(trialCss, 0);
// The trial sheet is tried both after the others and before them: the order of the sheets must not decide.
const ORDERS = {
  last: [...otherRules, ...trialRules.map(rule => ({ ...rule, order: rule.order + 10_000_000 }))],
  first: [...otherRules.map(rule => ({ ...rule, order: rule.order + 10_000_000 })), ...trialRules],
};

// ---------------------------------------------------------------- cascade

type Spec = [number, number, number];
const higher = (a: Spec, b: Spec) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function specificity(selector: string): Spec {
  const sum: Spec = [0, 0, 0];
  let rest = selector;
  const group = /:(is|not|has|where|matches)\(((?:[^()]|\([^()]*\))*)\)/;
  for (let found = group.exec(rest); found; found = group.exec(rest)) {
    if (found[1] !== "where") {
      const best = branches(found[2]!).map(specificity).sort(higher).at(-1) ?? [0, 0, 0];
      sum[0] += best[0]; sum[1] += best[1]; sum[2] += best[2];
    }
    rest = rest.replace(found[0], "");
  }
  rest = rest.replace(/\[[^\]]*\]/g, () => { sum[1] += 1; return ""; });
  rest = rest.replace(/::[\w-]+/g, () => { sum[2] += 1; return ""; });
  rest = rest.replace(/:[\w-]+(\([^)]*\))?/g, () => { sum[1] += 1; return ""; });
  rest = rest.replace(/#[\w-]+/g, () => { sum[0] += 1; return ""; });
  rest = rest.replace(/\.[\w-]+/g, () => { sum[1] += 1; return ""; });
  for (const [, , tag] of rest.matchAll(/(^|[\s>+~])([a-zA-Z][\w-]*)/g)) if (tag) sum[2] += 1;
  return sum;
}

function mediaApplies(media: string[], motion: "no-preference" | "reduce") {
  return media.every(condition => condition.includes("prefers-reduced-motion: no-preference") ? motion === "no-preference"
    : condition.includes("prefers-reduced-motion: reduce") ? motion === "reduce"
      : /^\(?forced-colors: none\)?$/.test(condition.replace(/^.*and\s+/, "")) && !/max-width|min-width|hover|pointer/.test(condition));
}

interface Env { rules: Rule[]; motion: "no-preference" | "reduce" }
type Hit = { spec: Spec; order: number; important: boolean; decls: Map<string, string> };
const hitCache = new WeakMap<Element, Map<Env, Hit[]>>();

function hits(el: Element, env: Env): Hit[] {
  let byEnv = hitCache.get(el);
  if (!byEnv) hitCache.set(el, byEnv = new Map());
  const cached = byEnv.get(env);
  if (cached) return cached;
  const found: Hit[] = [];
  for (const rule of env.rules) {
    if (rule.starting || !mediaApplies(rule.media, env.motion)) continue;
    let spec: Spec | null = null;
    for (const selector of branches(rule.selector)) {
      let matched = false;
      try {
        matched = !selector.includes("::") && el.matches(selector);
      } catch {
        matched = false;
      }
      if (!matched) continue;
      const own = specificity(selector);
      if (!spec || higher(own, spec) > 0) spec = own;
    }
    if (!spec) continue;
    for (const [name, value, important] of rule.decls) found.push({ spec, order: rule.order, important, decls: new Map([[name, value]]) });
  }
  byEnv.set(env, found);
  return found;
}

function cascaded(el: Element, name: string, env: Env): string | undefined {
  const inline = (el as HTMLElement).style?.getPropertyValue(name);
  if (inline) return inline;
  let best: Hit | undefined;
  for (const hit of hits(el, env)) {
    if (!hit.decls.has(name)) continue;
    if (!best) {
      best = hit;
      continue;
    }
    const diff = hit.important !== best.important ? (hit.important ? 1 : -1) : higher(hit.spec, best.spec) || hit.order - best.order;
    if (diff >= 0) best = hit;
  }
  return best?.decls.get(name);
}

function substitute(el: Element, value: string, env: Env): string {
  let text = value;
  for (let round = 0; round < 12 && text.includes("var("); round++) {
    text = text.replace(/var\(\s*(--[\w-]+)\s*(?:,((?:[^()]|\([^()]*\))*))?\)/g, (_all, name: string, fallback?: string) => {
      const known = customValue(el, name, env);
      return known !== undefined ? known : (fallback ?? "").trim();
    });
  }
  return text.trim();
}

function customValue(el: Element, name: string, env: Env): string | undefined {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const raw = cascaded(cur, name, env);
    // A custom property set to `initial` has no value, so var() takes its fallback.
    if (raw !== undefined) return raw === "initial" ? undefined : substitute(cur, raw, env);
  }
  return undefined;
}

const UA_HEADING = { h1: 2, h2: 1.5, h3: 1.17, h4: 1, h5: .83, h6: .67 } as Record<string, number>;

function fontSize(el: Element, env: Env): number {
  if (el === document.documentElement) return 16;
  const parent = fontSize(el.parentElement!, env);
  const raw = cascaded(el, "font-size", env);
  if (raw === undefined) return parent * (UA_HEADING[el.tagName.toLowerCase()] ?? 1);
  const value = substitute(el, raw, env);
  if (value === "inherit") return parent;
  const calc = /^calc\(\s*(-?[\d.]+)(px|rem|em)((?:\s*[*/]\s*-?[\d.]+)*)\s*\)$/.exec(value);
  if (calc) {
    // calc(<length> * a / b ...): a length times and divided by plain numbers, left to right.
    const base = Number(calc[1]) * (calc[2] === "px" ? 1 : calc[2] === "rem" ? 16 : parent);
    return [...calc[3]!.matchAll(/([*/])\s*(-?[\d.]+)/g)].reduce((sum, [, op, n]) => op === "*" ? sum * Number(n) : sum / Number(n), base);
  }
  const match = /^(-?[\d.]+)(px|rem|em)$/.exec(value);
  if (!match) throw new Error(`font-size ${value} on ${el.tagName}`);
  const n = Number(match[1]);
  return match[2] === "px" ? n : match[2] === "rem" ? n * 16 : n * parent;
}

function lineHeight(el: Element, env: Env): number {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const raw = cascaded(cur, "line-height", env);
    if (raw === undefined) continue;
    const value = substitute(cur, raw, env);
    if (value === "inherit") continue;
    if (/^[\d.]+$/.test(value)) return Number(value) * fontSize(el, env);
    const match = /^([\d.]+)(px|rem|em)$/.exec(value);
    if (match) return Number(match[1]) * (match[2] === "px" ? 1 : match[2] === "rem" ? 16 : fontSize(cur, env));
    if (value === "normal") break;
    throw new Error(`line-height ${value}`);
  }
  return 1.2 * fontSize(el, env);
}

function splitArgs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") depth -= 1;
    else if (text[index] === "," && depth === 0) {
      parts.push(text.slice(from, index).trim());
      from = index + 1;
    }
  }
  return [...parts, text.slice(from).trim()];
}

function color(expression: string): string {
  const text = expression.trim();
  if (/^#[0-9a-f]{6}$/i.test(text) || /^#[0-9a-f]{3}$/i.test(text)) return text;
  const mix = /^color-mix\(\s*in srgb\s*,([\s\S]*)\)$/i.exec(text);
  if (!mix) throw new Error(`colour ${text}`);
  const [first, second] = splitArgs(mix[1]!);
  const part = (item: string) => {
    const percent = /\s(\d+(?:\.\d+)?)%$/.exec(item);
    return { value: color(percent ? item.slice(0, percent.index) : item), percent: percent ? Number(percent[1]) : null };
  };
  const a = part(first!);
  const b = part(second!);
  const share = a.percent ?? (b.percent === null ? 50 : 100 - b.percent);
  return mixHex(b.value, a.value, share / 100);
}

function textColor(el: Element, env: Env): string {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const raw = cascaded(cur, "color", env);
    if (raw !== undefined) return color(substitute(cur, raw, env));
  }
  throw new Error("no colour");
}

function surface(el: Element, env: Env): string {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const raw = cascaded(cur, "background", env) ?? cascaded(cur, "background-color", env);
    if (raw === undefined) continue;
    const value = substitute(cur, raw, env);
    if (value === "none" || value === "transparent") continue;
    return color(value);
  }
  throw new Error("no surface");
}

// ---------------------------------------------------------------- the sample

const row = (role: TrialItem["role"], text: string): TrialItem => ({ id: role, position: role, sequence: role, role, title: "", text,
  details: [], complete: true, truncated: false });

const longList = Array.from({ length: 105 }, (_, index) => `${index + 1}. 項目`).join("\n");
const SAMPLE = [
  "# 見出し1", "", "## 見出し2", "", "### 見出し3", "", "###### 小さい見出し", "",
  "本文の段落です。[リンク](https://example.test/)", "",
  "1. 一つ目", "   1. 入れ子の一つ目", "      1. さらに入れ子", "2. 二つ目", "",
  "| 列 | 値 |", "| --- | --- |", "| あ | 1 |", "",
  longList,
].join("\n");

const settings: { name: string; fontSize: number; uiFontScale: number; uiDensity: UiDensity }[] = [
  { name: "standard", fontSize: 14, uiFontScale: 1, uiDensity: "standard" },
  { name: "compact", fontSize: 12, uiFontScale: .95, uiDensity: "compact" },
  { name: "large", fontSize: 16, uiFontScale: 1.15, uiDensity: "relaxed" },
];

const mounted: HTMLElement[] = [];
afterEach(() => { for (const element of mounted.splice(0)) element.remove(); });

function mount(entrance: "pane" | "dashboard", setting: (typeof settings)[number], theme = THEMES[0]!, overrides: Record<string, string> = {}): HTMLElement {
  const themed = document.createElement("div");
  themed.dataset.cmuxThemedRoot = "true";
  const vars = buildThemeVars({ theme, background: DEFAULT_THEME_BACKGROUND, fontFamily: "Consolas", lineHeight: 1.35,
    fontSize: setting.fontSize, uiFontScale: setting.uiFontScale, uiDensity: setting.uiDensity }) as Record<string, string>;
  for (const [name, value] of Object.entries({ ...vars, ...overrides })) themed.style.setProperty(name, String(value));
  const html = renderToStaticMarkup(<TrialTranscript items={[row("user", SAMPLE), row("assistant", SAMPLE)]} omitted={false} history={[]} />);
  const view = entrance === "dashboard" ? '<div class="cmux-dashboard-view"><section class="cmux-dashboard-chat-pane">' : "<div>";
  const close = entrance === "dashboard" ? "</section></div>" : "</div>";
  themed.innerHTML = `${view}<div class="trial-conversation" data-trial-conversation="sample">${html}</div>${close}`;
  document.body.append(themed);
  mounted.push(themed);
  return themed;
}

const articleOf = (host: HTMLElement, role: "user" | "assistant") => host.querySelector(`article[data-trial-role="${role}"]`)!;
const fixed = (value: number) => Math.round(value * 100) / 100;

// ---------------------------------------------------------------- F1B-03

describe("F1B-03 the same speech has the same size at both entrances, and follows the reader's scale", () => {
  // The reading size is the theme's --cmux-font-size-md (which the reader's scale and density move) times 14 / 13 in
  // whole pixels, the one conversation size, so it is T3's text-sm (14px) at the standard setting; h1 is T3's
  // 1.25rem / .875rem of it and the table is as big.
  const measure = (host: HTMLElement, env: Env) => {
    const body = articleOf(host, "assistant").querySelector("[data-trial-markdown]")!;
    const table = body.querySelector("table")!;
    const probes = { body, h1: body.querySelector("h1")!, p: body.querySelector("p")!, li: body.querySelector("li")!, table, th: table.querySelector("th")!, td: table.querySelector("td")! };
    return Object.fromEntries(Object.entries(probes).map(([name, element]) =>
      [name, [fixed(fontSize(element, env)), fixed(lineHeight(element, env))]])) as Record<string, number[]>;
  };
  const md = (setting: (typeof settings)[number]) => Number.parseFloat((buildThemeVars({ theme: THEMES[0]!, background: DEFAULT_THEME_BACKGROUND,
    fontFamily: "Consolas", lineHeight: 1.35, fontSize: setting.fontSize, uiFontScale: setting.uiFontScale, uiDensity: setting.uiDensity }) as Record<string, string>)["--cmux-font-size-md"]!);

  for (const [orderName, rules] of Object.entries(ORDERS)) {
    const env: Env = { rules, motion: "no-preference" };
    it.each(settings.map(setting => [setting.name, setting] as const))(`draws body, h1 and table alike in %s (trial sheet ${orderName})`, (_name, setting) => {
      const pane = measure(mount("pane", setting), env);
      const dashboard = measure(mount("dashboard", setting), env);
      expect(dashboard).toEqual(pane);
      const body = Math.round(md(setting) * 14 / 13);
      expect([pane.body![0], pane.p![0], pane.li![0], pane.table![0], pane.td![0], pane.th![0]]).toEqual([body, body, body, body, body, body]);
      expect(pane.h1![0]).toBeCloseTo(body * 1.4286, 1);
      if (setting.name === "standard") expect([pane.body![0], pane.h1![0], pane.table![0]]).toEqual([14, 20, 14]);
    });

    it(`follows a larger scale at both entrances alike: --cmux-font-size-md at 16px reads at 16 x 14 / 13 (trial sheet ${orderName})`, () => {
      // 1.25 x the standard 13px is 16px.
      const setting = { ...settings[0]!, uiFontScale: 1.25 };
      expect(md(setting)).toBe(16);
      const pane = measure(mount("pane", setting), env);
      const dashboard = measure(mount("dashboard", setting), env);
      expect(dashboard).toEqual(pane);
      expect(pane.body![0]).toBe(Math.round(16 * 14 / 13));
      expect(pane.table![0]).toBe(pane.body![0]);
      expect(pane.h1![0]).toBeCloseTo(pane.body![0]! * 1.4286, 1);
      expect(pane.h1![0]).toBeGreaterThan(20);
    });
  }
});

// ---------------------------------------------------------------- F1B-02

describe("F1B-02 the height moves with T3's ease-out", () => {
  const sample = () => {
    const host = document.createElement("div");
    host.dataset.trialConversation = "sample";
    host.innerHTML = renderToStaticMarkup(<TrialAnimatedHeight><p>本文</p></TrialAnimatedHeight>);
    document.body.append(host);
    mounted.push(host);
    return host.querySelector("[data-slot=trial-animated-height]")!;
  };

  it("takes 200ms along cubic-bezier(0, 0, 0.2, 1), which is Tailwind's ease-out; CSS's keyword is a different curve", () => {
    const element = sample();
    const env: Env = { rules: ORDERS.last, motion: "no-preference" };
    const transition = cascaded(element, "transition", env)!.replace(/\s+/g, " ");
    expect(transition).toBe("height 200ms cubic-bezier(0, 0, 0.2, 1)");
  });

  it("does not move under reduced motion", () => {
    const element = sample();
    expect(cascaded(element, "transition", { rules: ORDERS.last, motion: "reduce" })).toBe("none");
  });
});

// ---------------------------------------------------------------- F1B-04

describe("F1B-04 every kind of text on the speech's surface reads at the body's standard", () => {
  const env: Env = { rules: ORDERS.last, motion: "no-preference" };
  // The rules that reach an element do not depend on the theme, so one drawing is painted with each theme.
  let host!: HTMLElement;
  beforeAll(() => { host = mount("pane", settings[0]!); mounted.pop(); });
  afterAll(() => host.remove());
  const paint = (theme: (typeof THEMES)[number]) => {
    const vars = buildThemeVars({ theme, background: DEFAULT_THEME_BACKGROUND, fontFamily: "Consolas", lineHeight: 1.35,
      fontSize: 14, uiFontScale: 1, uiDensity: "standard" }) as Record<string, string>;
    for (const [name, value] of Object.entries(vars)) host.style.setProperty(name, String(value));
  };
  it("covers all 31 themes", () => expect(THEMES).toHaveLength(31));
  it.each(THEMES.map(theme => [theme.id, theme] as const))("keeps the contrast of each text role at 4.5 in %s", (_id, theme) => {
    paint(theme);
    const failures: string[] = [];
    let roles = 0;
    for (const who of ["user", "assistant"] as const) {
      const body = articleOf(host, who).querySelector("[data-trial-markdown]")!;
      for (const selector of ["p", "h1", "h2", "h3", "h6", "li", "td"]) {
        const element = body.querySelector(selector)!;
        const ratio = contrastRatio(textColor(element, env), surface(element, env));
        roles += 1;
        if (ratio < 4.5) failures.push(`${who} ${selector} ${ratio.toFixed(2)}`);
      }
    }
    expect(roles).toBe(14);
    expect(failures).toEqual([]);
  });
});

// ---------------------------------------------------------------- F1B-05

describe("F1B-05 the speaker's name is a heading level 3 for a screen reader", () => {
  it("names each speaker with a level-3 heading, hidden from the eyes", () => {
    const host = mount("pane", settings[0]!);
    const level = (element: Element) => {
      const aria = element.getAttribute("aria-level");
      if (element.getAttribute("role") === "heading") return Number(aria ?? 2);
      const tag = /^H([1-6])$/.exec(element.tagName);
      return tag ? Number(tag[1]) : null;
    };
    const headings = (who: "user" | "assistant") => Array.from(articleOf(host, who).children)
      .filter(child => level(child) !== null).map(child => [level(child), child.textContent]);
    expect(headings("user")).toEqual([[3, "あなた"]]);
    expect(headings("assistant")).toEqual([[3, "Codex"]]);
    const env: Env = { rules: ORDERS.last, motion: "no-preference" };
    const name = articleOf(host, "user").children[0]!;
    expect(cascaded(name, "clip", env)).toBe("rect(0, 0, 0, 0)");
    expect(cascaded(name, "position", env)).toBe("absolute");
  });
});

// ---------------------------------------------------------------- F1B-06

describe("F1B-06 numbered lists", () => {
  const env: Env = { rules: ORDERS.last, motion: "no-preference" };
  const kind = (list: Element) => {
    const declared = cascaded(list, "list-style-type", env);
    return declared ?? (list.tagName === "OL" ? "decimal" : "disc");
  };
  const depthOf = (list: Element) => { let depth = 0; for (let cur: Element | null = list; cur; cur = cur.parentElement) if (cur.tagName === "OL") depth += 1; return depth; };

  it("draws a nested list of the user's speech with numbers and the answer's with letters and roman numerals", () => {
    const host = mount("pane", settings[0]!);
    const kinds = (who: "user" | "assistant") => {
      const lists = Array.from(articleOf(host, who).querySelectorAll("ol")).filter(list => !list.querySelector(":scope > li:nth-child(100)"));
      return lists.map(list => [depthOf(list), kind(list)] as const).sort((a, b) => a[0] - b[0]);
    };
    expect(kinds("user").filter(item => item[0] >= 2)).toEqual([[2, "decimal"], [3, "decimal"]]);
    expect(kinds("assistant").filter(item => item[0] >= 2)).toEqual([[2, "lower-alpha"], [3, "lower-roman"]]);
  });

  it("leaves a gutter for the widest number a list reaches, as T3 does ((digits + 2)ch), in both speeches", () => {
    const host = mount("pane", settings[0]!);
    for (const who of ["user", "assistant"] as const) {
      const lists = Array.from(articleOf(host, who).querySelectorAll("ol"));
      const long = lists.find(list => list.querySelector(":scope > li:nth-child(100)"))!;
      const short = lists.find(list => !list.querySelector(":scope > li:nth-child(10)"))!;
      expect(long.children).toHaveLength(105);
      // The gutter is "(digits + 2)ch" with the digits the list says (--trial-ol-digits, F1B2-03), read out in ch.
      const gutter = (list: Element) => {
        const text = substitute(list, cascaded(list, "padding-inline-start", env)!, env).replace(/\s+/g, " ");
        const found = /^max\(1\.25rem, calc\(\((\d+) \+ 2\) \* 1ch\)\)$/.exec(text);
        return found ? `max(1.25rem, ${Number(found[1]) + 2}ch)` : text;
      };
      expect(gutter(long), who).toBe("max(1.25rem, 5ch)");
      expect(gutter(short), who).toMatch(/^max\(1\.25rem, 3ch\)$/);
    }
  });

  it("gives a list of ten to ninety-nine items room for two digits, and a checklist and a bullet list nothing new", () => {
    const host = document.createElement("div");
    // The conversation view's own Markdown draws the twelve items and says their digits (F1B2-03); the test writes
    // none of it (F1A3-24, F1B3-07): the mark is on that one list and nowhere else.
    const text = [...Array.from({ length: 12 }, (_, index) => `${index + 1}. 項目`), "", "段落", "", "- [ ] 未", "", "段落", "", "- 点"].join("\n");
    host.innerHTML = '<div data-trial-conversation="x"><article data-trial-role="assistant">' + renderToStaticMarkup(<TrialMarkdown text={text} />)
      + "</article></div>";
    document.body.append(host);
    mounted.push(host);
    expect(Array.from(host.querySelectorAll("[style]"), element => [element.tagName, element.getAttribute("style")])).toEqual([["OL", "--trial-ol-digits:2"]]);
    const [twelve] = Array.from(host.querySelectorAll("ol"));
    const [checklist, bullets] = Array.from(host.querySelectorAll("ul"));
    expect(twelve!.children).toHaveLength(12);
    expect([checklist!.classList.contains("is-checklist"), bullets!.classList.contains("is-checklist")]).toEqual([true, false]);
    expect(substitute(twelve!, cascaded(twelve!, "padding-inline-start", env)!, env).replace(/\s+/g, " ")).toBe("max(1.25rem, calc((2 + 2) * 1ch))");
    expect(cascaded(checklist!, "padding-inline-start", env)).toBe("0");
    expect(cascaded(bullets!, "padding-inline-start", env)).toBe("1.25rem");
  });
});

// ---------------------------------------------------------------- F1B-15

describe("F1B-15 every rule of the conversation view is under its root, branch by branch", () => {
  // A selector is rooted when its first compound is the root [data-trial-conversation], or a :is() / :where()
  // group whose every branch is rooted, and what it styles is the root or something under it: the first
  // combinator after that compound is not a sibling one (+ or ~), which would reach past the root (F1B2-09).
  // The rules that cannot be under the root are listed one by one.
  function leavesRoot(rest: string): boolean {
    let depth = 0;
    let index = 0;
    // The rest of the first compound (pseudo-classes, attributes, classes) up to the first combinator or space.
    for (; index < rest.length; index++) {
      const char = rest[index]!;
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (depth === 0 && /[\s>+~]/.test(char)) break;
    }
    return /^\s*[+~]/.test(rest.slice(index));
  }

  function rooted(selector: string): boolean {
    const text = selector.trim();
    if (text.startsWith("[data-trial-conversation]")) return !leavesRoot(text.slice("[data-trial-conversation]".length));
    const group = /^:(is|where)\(/.exec(text);
    if (!group) return false;
    let depth = 0;
    for (let index = group[0].length - 1; index < text.length; index++) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")" && --depth === 0) {
        return !leavesRoot(text.slice(index + 1)) && branches(text.slice(group[0].length, index)).every(rooted);
      }
    }
    return false;
  }

  // Not under the root, with the reason. Everything here is a rule of C2C (6439c7474) that this series did not change.
  const OUTSIDE: Record<string, string> = {
    ".trial-conversation": "the root element itself",
    ".trial-conversation__status": "a panel of the root",
    ".trial-conversation__search": "a panel of the root",
    ".trial-conversation__scroll": "the scroll area of the root",
    ".trial-conversation__requests": "a panel of the root",
    ".trial-conversation__request": "a panel of the root",
    ".trial-conversation__request fieldset": "a panel of the root",
    ".trial-conversation__request pre": "a panel of the root; under the root it would outrank .trial-request__detail's max-height",
    ".trial-conversation__option": "a choice of a question panel",
    ".trial-conversation__option small": "a choice of a question panel",
    ".trial-conversation__reply": "the composer of the root",
    ".trial-conversation__reply textarea": "the composer of the root",
    ".trial-conversation__error": "also drawn by the pane outside the root (TerminalPane)",
    ".trial-conversation__starting": "drawn by the pane outside the root, before the conversation has a tab (TerminalPane)",
    ".trial-conversation__history": "a button of the root",
    ".trial-conversation__tabs": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-dashboard-tabs": "the tab strip, drawn in the dashboard outside the root",
    ".trial-conversation__tab": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-conversation__tab:hover": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-conversation__tab.is-active": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-conversation__tab > [data-trial-tab]": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-conversation__tab > [data-trial-tab]:focus-visible": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-conversation__tabs [aria-pressed=\"true\"]": "the tab strip, drawn in the pane's tab bar outside the root",
    ".trial-dashboard-tabs [aria-pressed=\"true\"]": "the tab strip, drawn in the dashboard outside the root",
  };

  const selectors = trialRules.flatMap(rule => branches(rule.selector));

  // The selectors of a sheet that are neither under the root nor kept outside it on purpose (F1B2-09).
  const looseSelectors = (css: string) => parseSheet(css, 0, true).flatMap(rule => branches(rule.selector))
    .filter(selector => !rooted(selector) && !(selector in OUTSIDE));

  it("has every selector under the root or in the list of rules kept outside it", () => {
    expect(looseSelectors(trialCss)).toEqual([]);
  });

  it("F1B2-09 finds a rule that leaves the root by a sibling combinator or sits inside a condition block", () => {
    expect(looseSelectors("[data-trial-conversation] + .ordinary { color: red; }")).toEqual(["[data-trial-conversation] + .ordinary"]);
    expect(looseSelectors("[data-trial-conversation]~.ordinary { color: red; }")).toEqual(["[data-trial-conversation]~.ordinary"]);
    expect(looseSelectors("@supports (display: grid) { .ordinary { color: red; } }")).toEqual([".ordinary"]);
    expect(looseSelectors("@layer base { .ordinary { color: red; } }")).toEqual([".ordinary"]);
    expect(looseSelectors("@media (min-width: 1px) { @supports (display: grid) { .ordinary { color: red; } } }")).toEqual([".ordinary"]);
    expect(looseSelectors(":is([data-trial-conversation], [data-trial-conversation] .x) + .y { color: red; }"))
      .toEqual([":is([data-trial-conversation], [data-trial-conversation] .x) + .y"]);
  });

  it("F1B2-09 lets through a rule whose target is the root or something under it, in a condition block or not", () => {
    expect(looseSelectors("[data-trial-conversation] .a + .b, [data-trial-conversation] > .c, [data-trial-conversation]:hover .d { color: red; }")).toEqual([]);
    expect(looseSelectors("@supports (display: grid) { [data-trial-conversation] .ordinary { color: red; } }")).toEqual([]);
    expect(looseSelectors("@layer base { [data-trial-conversation] { color: red; } }")).toEqual([]);
    expect(looseSelectors("@keyframes move { from { opacity: 0; } to { opacity: 1; } }")).toEqual([]);
    expect(looseSelectors("[data-trial-conversation] { color: red; }")).toEqual([]);
  });

  it("F1B3-08 finds a rule nested in the root that reaches past it, and a rule that follows an @layer statement", () => {
    // CSS nesting: `& + .x` inside the root is `[root] + .x`; a nested rule with no `&` is under the root.
    expect(looseSelectors("[data-trial-conversation] { & + .ordinary { color: red; } }")).toEqual(["[data-trial-conversation] + .ordinary"]);
    expect(looseSelectors("[data-trial-conversation] { color: blue; & ~ .ordinary { color: red; } .inside { color: red; } }"))
      .toEqual(["[data-trial-conversation] ~ .ordinary"]);
    expect(looseSelectors("[data-trial-conversation], .other { & .a { color: red; } }")).toEqual([".other", ".other .a"]);
    // A statement ends at its semicolon: it is not the head of the rule after it.
    expect(looseSelectors("@layer base;\n.ordinary { color: red; }")).toEqual([".ordinary"]);
    expect(looseSelectors("@layer base, theme;\n@import url(x.css);\n@media (min-width: 1px) { .ordinary { color: red; } }")).toEqual([".ordinary"]);
    // And the ones that stay under the root pass.
    expect(looseSelectors("@layer base;\n[data-trial-conversation] .a { color: red; & .b { color: blue; } & > .c { color: blue; } }")).toEqual([]);
    expect(looseSelectors("[data-trial-conversation] { & + .ordinary { color: red; } }\n@layer base;")).toEqual(["[data-trial-conversation] + .ordinary"]);
  });

  it("keeps the list true: every rule it names is still there and still outside the root", () => {
    for (const selector of Object.keys(OUTSIDE)) {
      expect(selectors, selector).toContain(selector);
      expect(rooted(selector), selector).toBe(false);
    }
  });

  it("puts the rules of the rows of the conversation under the root", () => {
    for (const selector of selectors.filter(item => /trial-conversation__scroll/.test(item) && item !== ".trial-conversation__scroll")) {
      expect(rooted(selector), selector).toBe(true);
    }
  });

  it("splits a selector at its commas outside brackets and finds a branch of :is() that is not rooted", () => {
    expect(branches(":is(a, b) c, d")).toEqual([":is(a, b) c", "d"]);
    expect(rooted(":is([data-trial-conversation] .a, .trial-conversation__b) p")).toBe(false);
    expect(rooted(":is([data-trial-conversation] .a, [data-trial-conversation] .b) p")).toBe(true);
    expect(rooted("[data-trial-conversation] .a:not(.trial-conversation__b)")).toBe(true);
    expect(rooted(".x:is([data-trial-conversation] .a)")).toBe(false);
  });

  it("gives every Markdown rule the weight of three classes at least, counting inside :is() and :not()", () => {
    const markdown = selectors.filter(selector => selector.includes("data-trial-markdown"));
    expect(markdown.length).toBeGreaterThan(15);
    for (const selector of markdown) {
      const [ids, classes] = specificity(selector);
      expect(ids * 100 + classes, selector).toBeGreaterThanOrEqual(3);
    }
  });
});

// ---------------------------------------------------------------- F1A-18 (the ring of the question heading)

describe("F1A-18 the question heading shows where the focus went", () => {
  it("draws a ring on the heading for the keyboard (:focus-visible), under the root, and none for a pointer", () => {
    const found = trialRules.filter(rule => branches(rule.selector).includes("[data-trial-conversation] .trial-conversation__request legend:focus-visible"));
    expect(found).toHaveLength(1);
    const body = new Map(found[0]!.decls.map(([name, value]) => [name, value]));
    expect(body.get("outline")).toMatch(/^2px solid var\(--cmux-accent\)$/);
    expect(body.get("outline-offset")).toBeDefined();
    // The global ring leaves a tabindex=-1 element out (global.css), and a plain :focus rule would draw on a click.
    expect(trialRules.filter(rule => branches(rule.selector).some(selector => /legend:focus(?!-visible)/.test(selector)))).toEqual([]);
    expect(trialRules.some(rule => rule.decls.some(([name, value]) => name === "outline" && /^(none|0)\b/.test(value)
      && branches(rule.selector).some(selector => selector.includes("legend"))))).toBe(false);
  });
});

// ---------------------------------------------------------------- F1B-18

describe("F1B-18 the tests of the conversation view do not read the history", () => {
  it("calls neither git nor a child process in any C3f1 test, so a source without .git passes them", () => {
    const calls = new RegExp(["child_process", "execFileSync", "execSync", "spawnSync", "git (?:show|diff|log|rev-parse)"].join("|"));
    const own = "agentWireC3f1R1Style.test.tsx";
    const files = readdirSync("tests/unit").filter(name => /^agentWireC3f1.*\.test\.tsx?$/.test(name) && name !== own);
    expect(files.length).toBeGreaterThanOrEqual(10);
    const guilty = files.filter(name => calls.test(readFileSync(join("tests/unit", name), "utf8")));
    expect(guilty).toEqual([]);
  });

  it("checks the contract values and the fixed sample on their own: the chat tokens and the sheets as they are", () => {
    const tokens = read("src/global.css");
    const start = tokens.indexOf(":root");
    const block = tokens.slice(start, tokens.indexOf("\n}", start));
    expect(block).toContain("--cmux-chat-content-max-width: 46rem;");
    expect(block).toContain("--cmux-chat-message-surface: color-mix(in srgb, var(--cmux-text) 8%, var(--cmux-bg-solid));");
    expect(block).toContain("--cmux-chat-code-surface: color-mix(in srgb, var(--cmux-text) 4%, var(--cmux-bg-solid));");
    for (const file of ["src/components/dashboard/MarkdownView.css", "src/components/dashboard/DashboardChatSurface.css"]) {
      expect(read(file), file).not.toMatch(/data-trial|trial-/);
    }
  });
});
