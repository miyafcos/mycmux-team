import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { cmdForDrop } from "../../src/lib/cmdTab";

it("checks the current process again for every drop that needs special quoting", async () => {
  invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await cmdForDrop("s", ["D:/c$x"])).toBe(true);
  expect(await cmdForDrop("s", ["D:/$(echo ran)"])).toBe(false);
});

it("does not assume cmd for an unknown session or a failed lookup", async () => {
  invoke.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("offline"));
  expect(await cmdForDrop("unknown", ["D:/c$x"])).toBe(false);
  expect(await cmdForDrop("s", ["D:/c$x"])).toBe(false);
});

it("needs no lookup for ordinary paths", async () => {
  invoke.mockClear();
  expect(await cmdForDrop("s", ["D:/folder name"])).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});
