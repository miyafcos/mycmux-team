// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tabGroupingStrings } from "../../src/components/dashboard/dashboardStrings";
import { GroupingLiveChipBadge } from "../../src/components/layout/GroupingLiveChip";
import { formatLastOutputAgeCompact } from "../../src/components/layout/tabSweep";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import type { SeatKind } from "../../src/lib/seat";
import { sampleSeat } from "../helpers/sampleSeat";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse("2026-08-27T04:00:00.000Z");
let container: HTMLDivElement;
let root: Root;

function renderBadge(options: {
  declared?: boolean;
} = {}) {
  act(() => {
    root.render(
      <GroupingLiveChipBadge
        sessionId="session-target"
        declared={options.declared ?? false}
        tabAgentKind="codex"
        now={NOW}
      />,
    );
  });
}

function setSeat(kind: SeatKind | null) {
  useSessionAttentionStore.setState({ seatBySession: kind ? { "session-target": sampleSeat(kind) } : {} });
}

function liveBadge(): HTMLElement {
  const badge = container.querySelector<HTMLElement>(".cmux-tab-grouping-live");
  if (!badge) throw new Error("live badge not found");
  return badge;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  setSeat(null);
  container = document.createElement("div");
  document.body.replaceChildren(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("GroupingLiveChipBadge", () => {
  it("takes the status from the seat alone", () => {
    usePaneMetadataStore.setState({
      metadata: { "session-target": { processIsShell: false, agentStatus: "working" } },
      volatileMetadata: { "session-target": { outputActive: true } },
    });
    setSeat("working");
    renderBadge();
    expect(liveBadge().dataset.status).toBe("working");

    // Output on screen no longer says anything about the conversation.
    act(() => setSeat("ended"));
    expect(liveBadge().dataset.status).toBe("idle");

    act(() => setSeat("needs_answer"));
    expect(liveBadge().dataset.status).toBe("waiting");

    act(() => setSeat("error"));
    expect(liveBadge().dataset.status).toBe("error");
  });

  it.each([
    { seat: sampleSeat("cut", { since: NOW - 12 * 60_000 }), status: "error", label: "途中で停止 · 12分前" },
    { seat: sampleSeat("ended", { review: true, turn_ended_at: NOW - 5 * 60_000 }), status: "done", label: "要確認 · 返答 5分前" },
  ])("reads $label for an unopened tab", ({ seat, status, label }) => {
    usePaneMetadataStore.setState({
      metadata: { "session-target": { agentStatus: "idle", backendLastOutputAt: NOW - 60_000 } },
    });
    useSessionAttentionStore.setState({ seatBySession: { "session-target": seat } });
    renderBadge({ declared: true });
    expect(liveBadge().dataset.status).toBe(status);
    expect(liveBadge().getAttribute("aria-label")).toBe(label);
    expect(liveBadge().querySelector(".cmux-tab-grouping-live-age")).toBeNull();
  });

  it("does not treat metadata agentStatus working as production working", () => {
    usePaneMetadataStore.setState({
      metadata: { "session-target": { agentStatus: "working" } },
      volatileMetadata: {},
    });
    renderBadge();
    expect(liveBadge().dataset.status).toBe("idle");
  });

  it("uses volatile last-output time before metadata and updates its compact age", () => {
    const volatileTime = NOW - 2 * 60_000;
    usePaneMetadataStore.setState({
      metadata: {
        "session-target": {
          processIsShell: false,
          backendLastOutputAt: NOW - 60 * 60_000,
        },
      },
      volatileMetadata: {
        "session-target": { outputActive: true, backendLastOutputAt: volatileTime },
      },
    });
    setSeat("working");
    renderBadge();

    const expectedAge = formatLastOutputAgeCompact(volatileTime, NOW);
    expect(container.querySelector(".cmux-tab-grouping-live-age")?.textContent).toBe(expectedAge);

    act(() => usePaneMetadataStore.setState((state) => ({
      metadata: {
        ...state.metadata,
        "session-target": {
          ...state.metadata["session-target"],
          backendLastOutputAt: NOW - 3 * 60 * 60_000,
        },
      },
    })));
    expect(container.querySelector(".cmux-tab-grouping-live-age")?.textContent).toBe(expectedAge);
    expect(liveBadge().getAttribute("aria-label")).toBe(
      tabGroupingStrings.liveChipAriaDescription("作業中", expectedAge),
    );
  });
});
