import { describe, expect, it } from "vitest";
import { displayWindows, groupedWindowLabels } from "../../src/lib/accountRows";
import type { ProfileUsage } from "../../src/lib/ipc";

const window = (pct: number, resets_at = "") => ({ pct, resets_at });

describe("Gemini usage windows", () => {
  it("names each group once, on its first window", () => {
    expect(groupedWindowLabels(["Gemini 7d", "Gemini 5h", "Claude 7d", "Claude 5h"]))
      .toEqual(["Gemini 7d", "5h", "Claude 7d", "5h"]);
    expect(groupedWindowLabels(["Pro", "Flash", "Claude"])).toEqual(["Pro", "Flash", "Claude"]);
  });

  it("shows agy's four limits in order, Claude named once", () => {
    const row = {
      provider: "gemini", five_hour: null, seven_day: null, seven_day_sonnet: null, seven_day_opus: null,
      model_windows: [
        { key: "Gemini 7d", window: window(9.9, "2026-12-09T00:14:26+00:00") },
        { key: "Gemini 5h", window: window(0, "2026-12-03T06:06:46+00:00") },
        { key: "Claude 7d", window: window(0) },
        { key: "Claude 5h", window: window(0) },
      ],
    } as unknown as ProfileUsage;
    expect(displayWindows(row).map(({ label }) => label)).toEqual(["Gemini 7d", "5h", "Claude 7d", "5h"]);
  });
});
