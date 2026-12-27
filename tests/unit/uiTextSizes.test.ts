import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UI_TEXT_SIZES, buildThemeVars, scaleUiText } from "../../src/components/layout/themeVars";
import { getTheme } from "../../src/components/theme/themeDefinitions";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";

/** Sizes that do not follow "menus and buttons": conversation headings, the terminal's own size, and the dev mock. */
const OWN_SIZE = [/^src\/components\/dashboard\/MarkdownView\.css$/, /^src\/stores\/themeStore\.ts$/, /^src\/mock\//];
const FIXED = /(?<![-\w])font-size\s*:[^;}]*?(?<![-\w.])\d+(?:\.\d+)?px|\bfontSize:\s*(?:\d|["'`]\s*\d+(?:\.\d+)?px)|(?<![-\w])font:\s*["'`]?(?:[a-z0-9]+\s+)*\d+(?:\.\d+)?px/g;

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src"], { encoding: "utf8" })
  .split("\n").filter((name) => /\.(tsx?|css)$/.test(name));
const token = (px: number) => `--cmux-text-${String(px).replace(".", "-")}`;
const vars = (uiFontScale: number) => buildThemeVars({
  theme: getTheme("kyokuya"), background: DEFAULT_THEME_BACKGROUND, uiDensity: "standard",
  fontFamily: "Consolas", fontSize: 14, lineHeight: 1.35, uiFontScale,
}) as Record<string, string>;

describe("chrome text sizes", () => {
  it("finds no text size written as a number", () => {
    expect(files.length).toBeGreaterThan(300);
    const found = files.filter((name) => !OWN_SIZE.some((own) => own.test(name)))
      .flatMap((name) => (readFileSync(name, "utf8").match(FIXED) ?? []).map((text) => `${name}: ${text}`));
    expect(found, "use var(--cmux-text-<px>) from themeVars.ts").toEqual([]);
  });

  it("recognises every way a fixed size gets written", () => {
    for (const text of ["font-size: 12px", "font-size:11.5px", "font-size: max(12px, var(--x))", "fontSize: 12", 'fontSize: "12px"', 'font: "11px/1.4 x"', "font: 600 12px/1 x"]) {
      expect(text.match(FIXED), text).not.toBeNull();
    }
    for (const text of ["--cmux-font-size-xs: 11px", "font-size: var(--cmux-text-12)", "font-size: 1em", "fontSize: size", 'font: "inherit"']) {
      expect(text.match(FIXED), text).toBeNull();
    }
  });

  it("defines every size the components use", () => {
    const used = new Set(files.flatMap((name) => readFileSync(name, "utf8").match(/--cmux-text-\d+(?:-\d+)?/g) ?? []));
    expect([...used].filter((name) => !UI_TEXT_SIZES.some((px) => token(px) === name))).toEqual([]);
    const css = readFileSync("src/global.css", "utf8");
    for (const px of UI_TEXT_SIZES) expect(css).toContain(`${token(px)}: ${px}px;`);
  });

  it("leaves 100% as it was and scales every size together", () => {
    for (const px of UI_TEXT_SIZES) expect(vars(1)[token(px)]).toBe(`${px}px`);
    expect(UI_TEXT_SIZES.map((px) => vars(1.5)[token(px)])).toEqual(
      ["15px", "17px", "17px", "18px", "19px", "20px", "21px", "23px", "24px", "26px", "27px", "29px", "30px"]);
  });

  it("keeps small text readable down to 90% and shrinks it only below", () => {
    expect([10, 11, 12, 13].map((px) => scaleUiText(px, 0.95))).toEqual([10, 11, 11, 12]);
    expect([10, 11, 12, 13].map((px) => scaleUiText(px, 0.9))).toEqual([10, 11, 11, 12]);
    expect([10, 11, 12, 13, 14].map((px) => scaleUiText(px, 0.7))).toEqual([8, 9, 9, 9, 10]);
  });
});
