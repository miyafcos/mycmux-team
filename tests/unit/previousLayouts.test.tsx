// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviousLayouts } from "../../src/components/settings/tabs/PreviousLayouts";

const { list, restore } = vi.hoisted(() => ({ list: vi.fn(), restore: vi.fn() }));
vi.mock("../../src/lib/ipc", () => ({ listLayoutBackups: list }));
vi.mock("../../src/lib/layoutRecovery", () => ({
  restoreLayoutBackup: restore, geminiLayoutWarning: "Gemini の会話は自動では再開しません。",
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  list.mockReset();
  restore.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("opens the latest five snapshots with dates, names and counts and refreshes after restoring", async () => {
  const backups = Array.from({ length: 5 }, (_, index) => ({
    id: String(index), timestampMs: Date.UTC(2026, 11, 21 - index, 12), tabCount: 24 - index,
    workspaceNames: ["Workspace " + index, "Other"], hasGemini: index === 0,
  }));
  list.mockResolvedValueOnce({ backups }).mockResolvedValueOnce({ backups: [] });
  await act(async () => root.render(<PreviousLayouts />));
  expect(list).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("前の配置に戻す");
  expect(container.querySelector("button")?.textContent).toContain("5 つ");
  expect(container.textContent).not.toContain("Workspace 0");
  await act(async () => container.querySelector("button")!.click());
  const buttons = Array.from(container.querySelectorAll("button")).filter(button => button.textContent === "戻す");
  expect(buttons).toHaveLength(5);
  expect(container.textContent).toContain("Gemini の会話は自動では再開しません");
  for (const [i, backup] of backups.entries()) {
    const row = buttons[i].closest(".cmux-set-row")!;
    expect(row.textContent).toContain(new Date(backup.timestampMs).toLocaleString("ja-JP"));
    expect(row.textContent).toContain(backup.workspaceNames.join("、"));
    expect(row.textContent).toContain(`タブ ${backup.tabCount} 個`);
  }
  await act(async () => buttons[2].click());
  expect(restore).toHaveBeenCalledWith(backups[2]);
  expect(container.querySelector("button")?.textContent).toContain("0 つ");
  expect(container.textContent).toContain("戻せる配置はありません");
});

it("refreshes a prefetched count when the list is reopened", async () => {
  list.mockResolvedValueOnce({ backups: [] }).mockResolvedValueOnce({ backups: [
    { id: "new", timestampMs: Date.now(), tabCount: 3, workspaceNames: ["Other"] },
  ] });
  await act(async () => root.render(<PreviousLayouts />));
  const toggle = container.querySelector("button")!;
  expect(toggle.textContent).toContain("0 つ");
  await act(async () => toggle.click());
  expect(list).toHaveBeenCalledOnce();
  await act(async () => toggle.click());
  await act(async () => toggle.click());
  expect(toggle.textContent).toContain("1 つ");
  expect(container.textContent).toContain("Other");
});

it("keeps an unreadable backup list distinct from an empty one and retries on reopen", async () => {
  list.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ backups: [] });
  await act(async () => root.render(<PreviousLayouts />));
  const toggle = container.querySelector("button")!;
  expect(toggle.textContent).not.toContain("0 つ");
  await act(async () => toggle.click());
  expect(container.textContent).toContain("一覧を開き直してください");
  await act(async () => toggle.click());
  await act(async () => toggle.click());
  expect(container.textContent).toContain("戻せる配置はありません");
});
