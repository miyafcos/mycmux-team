import { invoke } from "@tauri-apps/api/core";

// Tauri's own list can still contain a label after native window creation failed.
export async function liveWindowLabels(): Promise<string[]> {
  const labels = await invoke<string[]>("live_window_labels");
  if (!Array.isArray(labels)) throw new Error("window_list_unavailable");
  return labels;
}
