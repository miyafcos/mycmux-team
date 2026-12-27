import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { notificationSettingsStrings, petSettingsStrings } from "../../src/components/settings/settingsStrings";
import { tabBodyStyle } from "../../src/components/settings/tabStyles";

const css = readFileSync("src/components/settings/tabs/lookScreens.css", "utf8");
const shared = readFileSync("src/components/settings/SettingsDialog.css", "utf8");
const globalCss = readFileSync("src/global.css", "utf8");
const em = Math.round(13 * 1.5);

it("keeps the history label together and lets shortcuts and service choices wrap first", () => {
  const history = shared.match(/\[data-settings-tab-body="tabsAndInput"\] \.cmux-set-row > \.cmux-set-text\s*\{[^}]*min-width: min\(([\d.]+)em, 100%\)/)!;
  expect(Number(history[1])).toBeGreaterThanOrEqual(notificationSettingsStrings.conversationHistoryModeLabel.length);
  expect(shared).toMatch(/\[data-settings-tab-body="keybindings"\] \.cmux-set-row[^{]*\{[^}]*flex-wrap: wrap;/);
  expect(shared).toMatch(/\.cmux-set-controls:has\(\.cmux-set-check\)\s*\{[^}]*flex: 1 1 min-content;/);
  expect(shared).toMatch(/\.cmux-pick\.is-face small\s*\{[^}]*display: inline-block;[^}]*white-space: nowrap;/);
  expect(shared).toMatch(/\.cmux-set-note\s*\{[^}]*text-wrap: balance;/);
});

describe("settings in a 400px window at 150%", () => {
  it("puts navigation above these screens and fits each history choice inside the row", () => {
    const media = css.match(/@media \(max-width: (\d+)px\)\s*\{\s*div:has\(> nav \+ \[data-settings-tab-body\] > \.cmux-set-narrow\)\s*\{([^}]+)\}/)!;
    expect(Number(media[1])).toBeGreaterThanOrEqual(400);
    expect(media[2]).toContain("flex-direction: column");
    expect(css).toMatch(/nav:has\(\+ \[data-settings-tab-body\] > \.cmux-set-narrow\)\s*\{[^}]*min-width: 100%;[^}]*max-height: 30%;/);
    expect(css).toMatch(/\.cmux-set-narrow \.cmux-set-controls\s*\{[^}]*min-width: 0;[^}]*max-width: 100%;/);
    expect(css).not.toContain(".cmux-set-narrow .cmux-set-seg");
    expect(shared).toMatch(/\.cmux-set-seg\s*\{[^}]*flex-wrap: wrap;[^}]*max-width: 100%;/);

    const inset = Number(globalCss.match(/--cmux-overlay-full-width: .*100vw - (\d+)px/)![1]);
    const rowPadding = Number(shared.match(/\.cmux-set-row\s*\{[^}]*padding: \d+px (\d+)px/)![1]);
    const buttonPadding = Number(shared.match(/\.cmux-set-seg button\s*\{[^}]*padding: \d+px (\d+)px/)![1]);
    // Panel and card borders, scrollbar, body and row padding.
    const inside = 400 - inset - 4 - 10 - 2 * (Number(tabBodyStyle.padding) + rowPadding);
    for (const label of Object.values(notificationSettingsStrings.conversationHistoryOptions)) {
      expect(label.length * em + buttonPadding * 2 + 3).toBeLessThanOrEqual(inside);
    }
  });

  it("caps a candidate column at the available width and allows for the installation label", () => {
    const grid = css.match(/\.cmux-set-narrow \.cmux-pick-grid\s*\{[^}]*minmax\(min\(100%, max\(150px, ([\d.]+)em\)\), 1fr\)/)!;
    // Card and opener padding and borders.
    expect(Number(grid[1]) * em).toBeGreaterThanOrEqual(petSettingsStrings.galleryInstalling.length * em + 14 + 18);
  });

  it("constrains the workspace opener and truncates the name inside it", () => {
    expect(css).toMatch(/\[data-pet-workspace\] \.cmux-set-opener\[aria-expanded\]\s*\{[^}]*max-width: min\(\d+em, 100%\);/);
    const name = css.match(/\.cmux-pet-name\s*\{([^}]+)\}/)![1];
    for (const rule of ["min-width: 0", "max-width: 100%", "overflow: hidden", "text-overflow: ellipsis", "white-space: nowrap"]) {
      expect(name).toContain(rule);
    }
  });
});
