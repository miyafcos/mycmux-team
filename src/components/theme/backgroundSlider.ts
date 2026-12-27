import type { ThemeBackgroundSettings } from "../../types";
import { useThemeStore } from "../../stores/themeStore";

type Field = "imageOpacity" | "imageBlur" | "wallpaperTone" | "sceneOpacity" | "sceneTone" | "panelOpacity" | "terminalOpacity";

/** The input can outlive its trial or the background another window replaced. */
export function backgroundSlider(
  key: Field,
  committed: number,
  save: (values: Partial<ThemeBackgroundSettings>) => void,
  scale = 100,
) {
  const { previewDrag } = useThemeStore.getState();
  return {
    onChange(next: number) {
      previewDrag(next === committed ? null : { background: { [key]: next / scale } });
    },
    onCommit(next: number) {
      const pending = useThemeStore.getState().dragPreview?.background;
      if (next !== committed && pending?.[key] === next / scale) save({ [key]: next / scale });
    },
    onCancel() {
      if (useThemeStore.getState().dragPreview?.background) previewDrag(null);
    },
  };
}
