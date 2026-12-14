import type { HanabiSceneId } from "../types/theme";
import * as art from "./hanabiIllustrations";

// Register each independent illustration once. Removing its entry also removes
// its ID from selection, validation and the persisted theme type.
export const ILLUSTRATIONS = [
  art.paperSky,
  art.ringedPlanet,
  art.jellyfishSea,
] as const;

export type IllustrationId = (typeof ILLUSTRATIONS)[number]["id"];

export function illustrationFor(id: IllustrationId) {
  return ILLUSTRATIONS.find(item => item.id === id)!;
}

export function isIllustration(id: HanabiSceneId): id is IllustrationId {
  return ILLUSTRATIONS.some(item => item.id === id);
}

export function usesReadingRegions(id: HanabiSceneId) {
  return isWaterside(id) || isIllustration(id);
}

/** Closed, local-only catalog: scene choices never start a wallpaper download. */
export const HANABI_SCENES: readonly { id: HanabiSceneId; label: string }[] = [
  { id: "winter-night", label: "冬の夜空" },
  { id: "summer-seaside", label: "夏の花火大会" },
  { id: "sakura-night", label: "桜の夜" },
  { id: "harbor-night", label: "港町の夜景" },
  { id: "onsen-autumn", label: "山あいの温泉街" },
  { id: "harbor-dawn", label: "夜明けの港" },
  { id: "lantern-river", label: "灯籠流し" },
  { id: "firefly-marsh", label: "蛍の沢" },
  ...ILLUSTRATIONS.map(({ id, label }) => ({ id, label })),
];

export type WatersideId = "harbor-dawn" | "lantern-river" | "firefly-marsh";

export function isWaterside(id: HanabiSceneId): id is WatersideId {
  return id === "harbor-dawn" || id === "lantern-river" || id === "firefly-marsh";
}

export function normalizeHanabiSceneId(value: unknown): HanabiSceneId {
  return HANABI_SCENES.find(scene => scene.id === value)?.id ?? "winter-night";
}
