import { emit, listen } from "@tauri-apps/api/event";
import { listPets } from "./ipc";
import { windowLabel } from "./windowContext";
import { candidatesFromListedPets } from "./pets";
import { usePetSettingsStore } from "../stores/petSettingsStore";

const PET_CATALOG_CHANGED = "mycmux://pet-catalog-changed";

// An open settings screen also needs the broken and removed pets in the same scan.
let scanWithDetails: (() => Promise<void>) | undefined;

export function registerPetSettingsScan(scan: () => Promise<void>): () => void {
  scanWithDetails = scan;
  return () => { if (scanWithDetails === scan) scanWithDetails = undefined; };
}

export function watchPetCatalog(): () => void {
  const stop = listen<string>(PET_CATALOG_CHANGED, ({ payload }) => {
    if (payload !== windowLabel()) void (scanWithDetails ?? loadPetCatalog)();
  });
  return () => { void stop.then((unlisten) => unlisten()); };
}

export function petCatalogChanged(): Promise<void> {
  // Each window reads the files itself. Never send image data through events.
  void emit(PET_CATALOG_CHANGED, windowLabel()).catch(() => console.warn("[pets] Could not notify other windows"));
  return (scanWithDetails ?? loadPetCatalog)();
}

/** Load external atlases only after display has been enabled. */
export async function loadPetCatalog(): Promise<void> {
  if (usePetSettingsStore.getState().petDisplayMode === "none") return;
  const request = usePetSettingsStore.getState().beginPetCatalogLoad();
  try {
    const listed = await listPets();
    if (usePetSettingsStore.getState().petDisplayMode === "none") return;
    usePetSettingsStore.getState().setPets(candidatesFromListedPets(listed).candidates, request);
  } catch (error) {
    console.warn("[pets] Failed to load pet catalog:", error);
  }
}
