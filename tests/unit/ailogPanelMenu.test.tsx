// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { PanelMenu } from "../../src/components/ailog/PanelMenu";
import { cancelAppConfirmations } from "../../src/lib/appConfirmation";
import { useAilogJobStore } from "../../src/stores/useAilogJobStore";

it("waits for confirmation before reimporting and explains what happens to missing logs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = useAilogJobStore.getState().startIndex;
  const startIndex = vi.fn(async () => {});
  useAilogJobStore.setState({ startIndex });
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(
      <PanelMenu summaryPreset="7d" onSummaryPreset={vi.fn()} onStartSummarize={vi.fn()} />,
    ));
    for (const answer of ["キャンセル", "取り込み直す"]) {
      await click("その他の操作");
      await click("全記録を取り込み直す");
      expect(startIndex).not.toHaveBeenCalled();
      const message = document.querySelector('[role="dialog"] p')?.textContent;
      expect(message).toContain("取り込み直");
      expect(message).toMatch(/元の記録.{0,20}残.{0,20}残/);
      await click(answer);
      if (answer === "キャンセル") expect(startIndex).not.toHaveBeenCalled();
    }
    expect(startIndex).toHaveBeenCalledTimes(1);
    expect(startIndex).toHaveBeenCalledWith(true);
  } finally {
    cancelAppConfirmations();
    await act(async () => root.unmount());
    useAilogJobStore.setState({ startIndex: original });
    host.remove();
    vi.unstubAllGlobals();
  }
});
