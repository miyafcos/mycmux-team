import { useEffect, useRef, useState } from "react";
import { useAilogPolling } from "../../hooks/useAilogPolling";
import { ailogRepriceNow } from "../../lib/ailog";
import { invalidateAilogCaches, useAilogStore } from "../../stores/ailogStore";
import { useAilogJobStore } from "../../stores/useAilogJobStore";
import { noteStyle, subtleButtonStyle } from "./ui";

export function RepriceStatus({ onDone }: { onDone: () => void }) {
  const status = useAilogJobStore((state) => state.index.status);
  const refresh = useAilogJobStore((state) => state.refreshIndexStatus);
  const phase = status?.reprice;
  const wasIndexing = useRef(status?.running);
  const [request, setRequest] = useState<"pending" | "failed" | null>(null);

  // Indexing already polls the same status and refreshes reports on its own stop.
  useAilogPolling({
    open: true,
    indexRunning: phase !== undefined && phase !== "done",
    summarizeRunning: false,
    eventsHealthy: false,
    refreshIndexStatus: async () => { if (!status?.running) await refresh(); },
    refreshSummarizeStatus: async () => {},
    refreshReports: async () => {
      if (phase !== "done") return;
      void useAilogStore.getState().refreshDetail();
      if (wasIndexing.current && !status?.running) return;
      invalidateAilogCaches();
      onDone();
    },
  });
  useEffect(() => { wasIndexing.current = status?.running; }, [status?.running]);

  async function resume() {
    setRequest("pending");
    try {
      await ailogRepriceNow();
      await refresh();
      setRequest(null);
    } catch {
      setRequest("failed");
    }
  }

  if (!phase || phase === "done") return null;
  return <div role="status" style={{ ...noteStyle, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "4px 16px" }}>
    {phase === "running" ? "費用を計算し直しています" : <>
      {phase === "failed" || request === "failed"
        ? "費用を計算し直せませんでした。"
        : "費用の再計算は、空きメモリが増えたら続けます。"}
      <button type="button" disabled={request === "pending"} style={subtleButtonStyle} onClick={resume}>
        今すぐ計算し直す
      </button>
    </>}
  </div>;
}
