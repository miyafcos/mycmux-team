import { create } from "zustand";
import { useToastStore } from "../stores/toastStore";
import { useUiStore } from "../stores/uiStore";

declare const __MYCMUX_RELEASE_NOTES__: { version: string; body: string };
export const releaseNotes = typeof __MYCMUX_RELEASE_NOTES__ === "undefined"
  ? null : __MYCMUX_RELEASE_NOTES__;

// The title bar clears the tab request before App Info mounts.
export const useReleaseNotesRequested = create<boolean>(() => false);

const lastVersionKey = "mycmux-last-app-version";

// Snapshot before first-launch setup can write its own defaults.
function hasPreviousSettings(): boolean {
  try {
    return "mycmux-settings" in localStorage;
  } catch {
    return false;
  }
}
const previouslyConfigured = hasPreviousSettings();

export function announceReleaseNotes(): void {
  if (!releaseNotes?.body) return;
  const { version } = releaseNotes;
  try {
    const previous = localStorage.getItem(lastVersionKey);
    if (previous === version) return;
    localStorage.setItem(lastVersionKey, version);
    // Older releases wrote settings but did not record the version.
    if (previous === null) {
      if (!previouslyConfigured) return;
    } else if (!/^\d+\.\d+\.\d+$/.test(previous) || version.localeCompare(previous, "en", { numeric: true }) <= 0) {
      return;
    }
  } catch {
    // Without a durable marker, a notice could repeat on every launch.
    return;
  }
  useToastStore.getState().pushToast(`mycmux を v${version} に更新しました。`, "info", {
    label: "変わったことを見る",
    run: () => {
      useReleaseNotesRequested.setState(true);
      useUiStore.getState().requestSettingsTab("appInfo");
    },
  }, undefined, undefined, "system");
}
