import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

import { previewLine } from "../../src/components/workspace/launcherModel";
import { withoutImageMarks } from "../../src/lib/imageMarks";
import { crsmListSessions } from "../../src/lib/ipc";

const RECORDED = "user: [Image #1] ひかりスタの台割を直して\nuser: [Image: source: C:\\pictures\\uploads\\20261226\\2026122";

describe("the title of a conversation that began with a picture", () => {
  beforeEach(() => invoke.mockReset());

  it.each([
    ["[Image #1] ひかりスタの台割を直して", "ひかりスタの台割を直して"],
    ["[Image #1] [Image #2] 2 枚を比べて", "2 枚を比べて"],
    ["この図 [Image #3] を直して", "この図 を直して"],
    [RECORDED, "user: ひかりスタの台割を直して"],
    ["user: [Image: source: C:\\a b\\c.png]\r\nuser: 先に送った図の続き", "user: 先に送った図の続き"],
  ])("keeps only the typed words: %s", (raw, shown) => {
    expect(withoutImageMarks(raw)).toBe(shown);
  });

  it.each([
    ["[Image #1]", "[Image #1]"],
    ["user: [Image #1]\nuser: [Image: source: C:\\a\\b.png]", "user: [Image #1]"],
    ["[Image: source: C:\\a\\b.png]", "[Image: source: C:\\a\\b.png]"],
    ["", ""],
  ])("never leaves a title empty: %s", (raw, shown) => {
    expect(withoutImageMarks(raw)).toBe(shown);
  });

  it.each(["ふつうの文", "user: 画像 [Image] の話", "[Image #x] は番号ではない", "説明: [Image: source: の書き方\n次の行"])("leaves other text alone: %s", (raw) => {
    expect(withoutImageMarks(raw)).toBe(raw);
  });

  it("cleans both the list and the launcher's rows", async () => {
    invoke.mockResolvedValue({ sessions: [
      { kind: "claude", id: "a", label: "[Image #1] ひかりスタの台割を直して", preview: RECORDED },
      { kind: "codex", id: "b", label: "ふつうの文", preview: "user: ふつうの文" },
    ] });
    const rows = await crsmListSessions();
    expect(rows.map((row) => row.label)).toEqual(["ひかりスタの台割を直して", "ふつうの文"]);
    expect(rows.map((row) => previewLine(row.preview))).toEqual(["ひかりスタの台割を直して", "ふつうの文"]);
  });
});
