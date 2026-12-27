import { act } from "react";
import { createRoot } from "react-dom/client";
import { ResumeSessionsPanel } from "../../src/components/layout/ResumeSessionsPanel";
import { useResumeStore } from "../../src/stores/resumeStore";

export async function openResumePanel() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  useResumeStore.setState({ panel: {
    restorePending: false,
    rows: [{ agentSessionId: "conversation", tabId: "tab", title: "Reply", workspace: "Study", at: null, state: "midway" }],
    onContinue() {}, onDismiss() {}, onClose() {},
  } });
  await act(async () => root.render(<ResumeSessionsPanel />));
  return {
    panel: host.querySelector("section")!,
    async close() {
      await act(async () => root.unmount());
      useResumeStore.setState({ panel: null });
      host.remove();
    },
  };
}
