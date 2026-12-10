import { invoke as tauriInvoke } from "@tauri-apps/api/core";

export * from "@tauri-apps/api/core";

let pendingInvokes = 0;

export function pendingAppInvokes(): number {
  return pendingInvokes;
}

export async function invoke<T>(...args: Parameters<typeof tauriInvoke>): Promise<T> {
  pendingInvokes++;
  try {
    return await tauriInvoke<T>(...args);
  } finally {
    pendingInvokes--;
  }
}
