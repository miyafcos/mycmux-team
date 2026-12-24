import { describe, expect, it, vi } from "vitest";
import { WORKING_INDICATOR_PATTERNS } from "../../src/components/terminal/XTermWrapper";
import { deriveDisplayStatus, dispatchStateLabel } from "../../src/lib/notificationStatus";
import type { PaneMetadata } from "../../src/stores/paneMetadataStore";

describe("deriveDisplayStatus", () => {
  const now = 1_725_000_000_000;

  it.each([
    [undefined, "idle"],
    [{ processIsShell: true }, "idle"],
    [{ processIsShell: false }, "idle"],
    [{ processIsShell: false, outputActive: true }, "working"],
    [{ processIsShell: false, workingPatternVisible: true }, "working"],
    [{ processIsShell: true, outputActive: true, workingPatternVisible: true }, "idle"],
    [{ agentStatus: "waiting" }, "waiting"],
    [{ agentStatus: "waiting", processIsShell: false, outputActive: true }, "waiting"],
    [{ processIsShell: false, backendLastOutputAt: now - 15_000 }, "working"],
    [{ processIsShell: false, backendLastOutputAt: now - 20_000 }, "idle"],
    [{ agentStatus: "waiting", processIsShell: false, backendLastOutputAt: now - 1 }, "waiting"],
    [{ processIsShell: true, backendLastOutputAt: now - 1 }, "idle"],
  ] as Array<[PaneMetadata | undefined, "waiting" | "working" | "idle"]>)(
    "derives %j as %s",
    (meta, expected) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(deriveDisplayStatus(meta)).toBe(expected);
      vi.restoreAllMocks();
    },
  );
});

describe("dispatchStateLabel", () => {
  it.each([
    "CLOSED", "DONE", "DONE_NEEDS_REVIEW", "ASK", "NO_LOG", "RUNNING", "RATE_LIMITED", "STALL", "UNKNOWN",
  ] as const)("does not expose the internal enum %s", (state) => {
    const label = dispatchStateLabel(state);
    expect(label).not.toBe(state);
    // Every label is user-facing Japanese, never a raw enum or placeholder.
    expect(label).toMatch(/[぀-ヿ一-鿿]/);
  });
});

describe("WORKING_INDICATOR_PATTERNS", () => {
  const matchesWorkingPattern = (line: string): boolean => (
    WORKING_INDICATOR_PATTERNS.some((pattern) => pattern.test(line))
  );

  it("matches a Claude-style working indicator", () => {
    expect(matchesWorkingPattern("Thinking... (esc to interrupt)")).toBe(true);
  });

  it.each([
    "/ Responding\u2026 0.3s                    40s \u219343.9k [stop]",
    "| Waiting for response\u2026 1.5s   32s [stop]",
    "esc to cancel                      auto \u00b7 high",
  ])("matches the running footer %s", (line) => {
    expect(matchesWorkingPattern(line)).toBe(true);
  });

  it.each(["Esc to cancel \u00b7 Tab to amend", "press the [stop]", "? for shortcuts"])("does not match %s", (line) => {
    expect(matchesWorkingPattern(line)).toBe(false);
  });

  it("does not match a plain prompt", () => {
    expect(matchesWorkingPattern("Ready for your next instruction >")).toBe(false);
  });
});
