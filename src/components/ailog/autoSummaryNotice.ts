import { useAiSettingsStore } from "../../stores/aiSettingsStore";
import { useToastStore } from "../../stores/toastStore";

export function offerAutoSummary(): void {
  const ai = useAiSettingsStore.getState();
  if (ai.ailogAutoSummaryEnabled !== null) return;

  // Only upgrades have no value. Closing the notice also counts as declining.
  ai.setAilogAutoSummaryEnabled(false);
  if (!ai.aiEnabled) return;

  useToastStore.getState().pushToast(
    "記録の取り込み後に、直近7日間の会話をAIに送って自動で要約しますか？（1日40件まで）",
    "info",
    undefined,
    [
      {
        label: "オンにする",
        run: () => {
          const current = useAiSettingsStore.getState();
          if (current.aiEnabled) current.setAilogAutoSummaryEnabled(true);
        },
      },
      { label: "オフのまま", run: () => ai.setAilogAutoSummaryEnabled(false) },
    ],
    Infinity,
    "system",
  );
}
