import { settingsStrings } from "../components/settings/settingsStrings";

export function warnUnreadableSettings(result: keyof typeof settingsStrings.unreadableSaved): void {
  // Hydration can discover damage while toastStore is still importing settingsStore.
  void import("./toastStore").then(({ useToastStore }) => {
    useToastStore.getState().pushToast(settingsStrings.unreadableSaved[result], "warning");
  });
}
