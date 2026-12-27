import { invoke } from "@tauri-apps/api/core";
import { needsShellQuoting } from "./droppedPath";

// A tab can switch shells without changing its launch command or window title.
export async function cmdForDrop(sessionId: string, paths: readonly string[]): Promise<boolean> {
  if (!paths.some(needsShellQuoting)) return false;
  try {
    return await invoke<boolean>("is_session_cmd", { sessionId }) === true;
  } catch {
    return false;
  }
}
