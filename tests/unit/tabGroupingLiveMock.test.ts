import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tabGroupingStrings } from "../../src/components/dashboard/dashboardStrings";

// Set MYCMUX_LIVE_MOCK_DIR to the directory where
// scripts/build_grouping_live_mock.ps1 wrote the generated mock.
// The source checks run by default. HTML checks use the selected artifact.
const GUIDE_HEADINGS = ["① 案を比較する", "② 内容を編集する", "③ 適用前に確認する", "④ 適用して元に戻す"];

const files = {
  exists: (path: string) => existsSync(path),
  directories: (path: string) => readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name),
  readHtml: (path: string) => readFileSync(path, "utf8"),
};

function latestGeneratedHtml(fs = files, env = process.env): string | null {
  const outputParent = env.MYCMUX_LIVE_MOCK_DIR;
  if (!outputParent || !fs.exists(outputParent)) return null;
  const directory = fs.directories(outputParent)
    .filter((name) => name.startsWith("タブ再配置_動くモック_"))
    .sort((left, right) => right.localeCompare(left, "ja"))[0];
  if (!directory) return null;
  const indexPath = join(outputParent, directory, "index.html");
  return fs.exists(indexPath) ? fs.readHtml(indexPath) : null;
}

const generatedHtml = latestGeneratedHtml();

describe("Tab grouping live mock artifact", () => {
  it("requires an explicit directory for the generated artifact", () => {
    const parent = join("sample", "selected-artifact");
    const older = "タブ再配置_動くモック_20340910";
    const newer = "タブ再配置_動くモック_20340911";
    const index = join(parent, newer, "index.html");
    const fs = {
      exists: vi.fn((path: string) => path === parent || path === index),
      directories: vi.fn((_path: string) => [older, "unrelated", newer]),
      readHtml: vi.fn((_path: string) => "<html>sample</html>"),
    };
    expect(latestGeneratedHtml(fs, {})).toBeNull();
    expect(latestGeneratedHtml(fs, { MYCMUX_LIVE_MOCK_DIR: "" })).toBeNull();
    expect(fs.exists).not.toHaveBeenCalled();
    expect(fs.directories).not.toHaveBeenCalled();
    expect(fs.readHtml).not.toHaveBeenCalled();
    expect(latestGeneratedHtml(fs, { MYCMUX_LIVE_MOCK_DIR: parent })).toBe("<html>sample</html>");
    expect(fs.exists.mock.calls).toEqual([[parent], [index]]);
    expect(fs.directories.mock.calls).toEqual([[parent]]);
    expect(fs.readHtml.mock.calls).toEqual([[index]]);
  });

  it.skipIf(generatedHtml === null)(
    "is a self-contained HTML file with the real Panel bundle (requires an explicitly selected generated mock)",
    () => {
      const html = generatedHtml ?? "";
      expect(html).not.toMatch(/<script\b[^>]*\bsrc=/i);
      expect(html).not.toMatch(/<link\b[^>]*\bhref=/i);
      expect(html).not.toMatch(/https?:\/\//i);
      expect(html).toContain("cmux-tab-grouping");
      expect(html).toContain("MYCMUX_GROUPING_LIVE_MOCK");
    },
  );

  it("defines the four contextual guide headings in the mock (and ships them when a build is present)", () => {
    const source = readFileSync("src/mock/tabGroupingLiveMock.tsx", "utf8");
    for (const heading of GUIDE_HEADINGS) {
      expect(source).toContain(`title: "${heading}"`);
      if (generatedHtml !== null) expect(generatedHtml).toContain(heading);
    }
  });

  it("documents and captures the edit-map step", () => {
    const source = readFileSync("src/mock/tabGroupingLiveMock.tsx", "utf8");
    const buildScript = readFileSync("scripts/build_grouping_live_mock.ps1", "utf8");
    expect(source).toContain("左のグループで「再配置する」「現状維持」を選びます。");
    expect(source).toContain("タブを選んで、右の配置図で移動先の表示場所をクリックします。");
    expect(source).toContain("タブはドラッグして移動先の表示場所へ落とせます。");
    expect(tabGroupingStrings.editMapLegend).toBe("タブを選んで、右の配置図で移動先の表示場所をクリックします");
    expect(source).toContain("「変更対象のみ表示」で動くタブだけに絞れます。");
    expect(source).toContain("tabGroupingStrings.editPlan");
    expect(source).toContain('params.get("step") !== "2"');
    expect(buildScript).toContain("preview_step2.png");
    expect(buildScript).toContain("preview_step2_light.png");
    expect(buildScript).toContain('data-mock-step="2"');
  });

  it("anchors the portal overlay beside the mock chrome", () => {
    const css = readFileSync("src/mock/tabGroupingLiveMock.css", "utf8");
    expect(css).toContain(
      'html[data-live-mock="MYCMUX_GROUPING_LIVE_MOCK"] > body > .cmux-overlay-backdrop',
    );
    expect(css).not.toMatch(/\.grouping-live-mock\s+\.cmux-overlay-(?:backdrop|panel)/);
  });

  it("does not route the Tauri stub through the production Vite config", () => {
    const productionConfig = readFileSync("vite.config.ts", "utf8");
    const diff = execFileSync("git", ["diff", "--", "vite.config.ts"], { encoding: "utf8" });
    expect(productionConfig).not.toContain("tauriStub");
    expect(productionConfig).not.toContain("MYCMUX_GROUPING_LIVE_MOCK");
    expect(diff).toBe("");
  });
});
