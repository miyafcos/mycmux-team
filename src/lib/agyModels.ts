/**
 * The models the installed agy offers. `agy models` asks Google and can take
 * well over a minute or never finish, so a picker shows the last list read
 * (kept across restarts) while a new read runs behind it.
 */
import { invoke } from "@tauri-apps/api/core";
import { isValidLaunchSpecValue, type ModelChoice } from "./agentCatalog";

const CACHE_KEY = "mycmux.agyModels";
const REFRESH_AFTER_MS = 10 * 60_000;

let reading = false;
let lastReadStarted = 0;

function onlyChoices(value: unknown): ModelChoice[] {
  if (!Array.isArray(value)) return [];
  return value.filter((choice): choice is ModelChoice => Boolean(choice)
    && typeof choice.value === "string" && isValidLaunchSpecValue(choice.value)
    && typeof choice.label === "string");
}

/** Empty until agy's list has been read once. */
export function cachedAgyModels(): readonly ModelChoice[] {
  try {
    return onlyChoices(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export async function refreshAgyModels(): Promise<void> {
  if (reading || Date.now() - lastReadStarted < REFRESH_AFTER_MS) return;
  reading = true;
  lastReadStarted = Date.now();
  try {
    const choices = onlyChoices(await invoke("agy_model_choices"));
    if (choices.length) localStorage.setItem(CACHE_KEY, JSON.stringify(choices));
  } catch {
    // The last list, or the fixed one, stays.
  } finally {
    reading = false;
  }
}

export function __resetAgyModelsForTests(): void {
  reading = false;
  lastReadStarted = 0;
}
