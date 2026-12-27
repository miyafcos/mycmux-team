import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { THEMES } from "../../src/components/theme/themeDefinitions";

describe("L6 theme documentation and transcript readability", () => {
  it("documents the actual theme count and the button that expands the picker", () => {
    const readme = readFileSync("README.md", "utf8");
    expect(readme).toContain("テーマ " + THEMES.length + " 本");
    expect(readme).toContain("すべてのテーマを表示（" + THEMES.length + "）");
    expect(readme).toMatch(/^テーマ \d+ 本は .*花火.*です。$/m);
  });
});
