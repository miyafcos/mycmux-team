import { describe, expect, it, vi } from "vitest";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";

const NOW = 1_800_000_000_000;

describe("process observation clock", () => {
  it.each([[59_999, false], [60_000, true]] as const)("H3 resets the setter series only from the named sixty-second threshold (%i)", (rollback, accepted) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      usePaneMetadataStore.setState({ volatileMetadata: {} });
      usePaneMetadataStore.getState().setLiveAgent("parent-pty", "claude", true, { agentSessionId: "A", startedAt: NOW - 1000 });
      vi.setSystemTime(NOW - rollback);
      usePaneMetadataStore.getState().setLiveAgent("parent-pty", null, false);
      expect(usePaneMetadataStore.getState().volatileMetadata["parent-pty"].ptyAlive).toBe(!accepted);
    } finally { vi.useRealTimers(); }
  });
});
