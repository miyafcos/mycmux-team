import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { ThemeBackgroundSettings, ThemeDefinition } from "../../types";
import { relativeLuminance } from "../../components/theme/colorContrast";
import { normalizeHanabiSceneId } from "../hanabiScenes";
import { scenerySkyColor } from "../hanabiScenery";
import { compositeOver, rgbToHex } from "./oklab";

export function sampleImage(pixels: Uint8ClampedArray): string | undefined {
  let red = 0, green = 0, blue = 0, weight = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3];
    red += pixels[i] * alpha;
    green += pixels[i + 1] * alpha;
    blue += pixels[i + 2] * alpha;
    weight += alpha;
  }
  return weight ? rgbToHex({ red: red / weight, green: green / weight, blue: blue / weight }) : undefined;
}

// Sample the same local asset as AppBackgroundLayer, once per change, never per slider tick.
function useImageSample(path: string) {
  const [sample, setSample] = useState<{ path: string; color?: string }>();
  useEffect(() => {
    if (!path) return;
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 24;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      try {
        ctx.drawImage(image, 0, 0, 24, 24);
        setSample({ path, color: sampleImage(ctx.getImageData(0, 0, 24, 24).data) });
      } catch { /* The host may restrict canvas reads for a local image. */ }
    };
    image.src = convertFileSrc(path);
    return () => { image.onload = null; };
  }, [path]);
  return sample?.path === path ? sample.color : undefined;
}

export function backgroundPixel(theme: ThemeDefinition, bg: ThemeBackgroundSettings, photo?: string): string {
  const base = theme.chrome.background;
  if (bg.mode === "scene") {
    // In the light illustrations the lower half can be much darker than
    // the sky under the headings and first terminal lines.
    const light = theme.colorScheme === "light";
    const [red, green, blue] = scenerySkyColor(normalizeHanabiSceneId(bg.sceneId), light ? 0.20 : 0.55, light);
    const tone = bg.sceneTone ?? 0;
    const sky = compositeOver(tone > 0 ? "#ffffff" : "#000000", Math.abs(tone), rgbToHex({ red, green, blue }));
    return compositeOver(sky, bg.sceneOpacity ?? 1, base);
  }
  const image = compositeOver(photo ?? base, bg.imageOpacity, base);
  return compositeOver(bg.wallpaperTone > 0 ? theme.chrome.surface : "#000000", Math.abs(bg.wallpaperTone), image);
}

/** Retain the previous ink around the black/white crossover during adjustment. */
export function surfaceInk(pixel: string, previous?: string) {
  const luminance = relativeLuminance(pixel);
  const boundary = previous === "#ffffff" ? 0.195 : previous === "#000000" ? 0.165 : 0.179;
  return luminance < boundary ? "#ffffff" : "#000000";
}

export function useSurfaceInk(theme: ThemeDefinition, bg: ThemeBackgroundSettings, presetPath: string, panel: boolean, terminal: boolean) {
  const image = bg.mode === "image" ? bg.imagePath : bg.mode === "preset" ? presetPath : "";
  const sample = useImageSample(panel || terminal ? image : "");
  const last = useRef<{ panel?: string; terminal?: string }>({});
  const pixel = panel || terminal ? backgroundPixel(theme, bg, sample) : "";
  const panelInk = panel ? surfaceInk(compositeOver(theme.chrome.surface, bg.panelOpacity, pixel), last.current.panel) : undefined;
  const terminalBackdrop = terminal ? compositeOver(theme.terminal.background, bg.terminalOpacity, pixel) : undefined;
  const terminalInk = terminalBackdrop ? surfaceInk(terminalBackdrop, last.current.terminal) : undefined;
  useLayoutEffect(() => { last.current = { panel: panelInk, terminal: terminalInk }; }, [panelInk, terminalInk]);
  return { panelInk, terminalInk, terminalBackdrop };
}
