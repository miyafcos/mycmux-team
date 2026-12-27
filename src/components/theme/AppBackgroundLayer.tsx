import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { ThemeBackgroundSettings } from "../../types";
import { WinterNightBackground } from "./WinterNightBackground";

/**
 * Paints the wallpaper and the tone layer over it.
 *
 * `toneColor` is what a positive `wallpaperTone` moves the wallpaper toward —
 * the active theme's paper, so a warm theme stays warm instead of silting up
 * with grey. A negative tone is the old black scrim, which is what dark themes
 * keep using (design memo section 4).
 */
export function AppBackgroundLayer({
  background,
  presetImagePath,
  tone,
  toneColor,
  sidebarWidth,
  terminalColor,
}: {
  background: ThemeBackgroundSettings;
  /** Cached full-resolution file for the selected preset; "" until it lands. */
  presetImagePath: string;
  tone: number;
  toneColor: string;
  sidebarWidth: number;
  terminalColor?: string;
}) {
  const userImageUrl = background.mode === "image" && background.imagePath
    ? convertFileSrc(background.imagePath)
    : "";
  // No path means the wallpaper has not been downloaded yet. Painting nothing
  // leaves the theme's own colour showing, which is what the settings already
  // fall back to, and the fetch is running in the background.
  const presetImageUrl = background.mode === "preset" && presetImagePath
    ? convertFileSrc(presetImagePath)
    : "";
  const finalImageUrl = userImageUrl || presetImageUrl;
  const [currentImageUrl, setCurrentImageUrl] = useState(finalImageUrl);
  const [previousImageUrl, setPreviousImageUrl] = useState("");
  const [fadeStarted, setFadeStarted] = useState(false);
  const currentImageUrlRef = useRef(finalImageUrl);

  useEffect(() => {
    if (background.mode === "scene") {
      currentImageUrlRef.current = "";
      setPreviousImageUrl("");
      setCurrentImageUrl("");
      return;
    }
    if (finalImageUrl === currentImageUrlRef.current) {
      return;
    }

    const previousUrl = currentImageUrlRef.current;
    currentImageUrlRef.current = finalImageUrl;
    setPreviousImageUrl(previousUrl);
    setCurrentImageUrl(finalImageUrl);
    setFadeStarted(false);

    const frameId = window.requestAnimationFrame(() => setFadeStarted(true));
    const timeoutId = window.setTimeout(() => {
      setPreviousImageUrl("");
    }, 420);

    return () => {
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
    };
  }, [finalImageUrl, background.mode]);

  const hasVisualBackground = Boolean(currentImageUrl || previousImageUrl);
  const toneStrength = Math.abs(tone);
  const toneOpacity = currentImageUrl
    ? toneStrength
    : previousImageUrl && !fadeStarted
      ? toneStrength
      : 0;

  const renderImageLayer = (imageUrl: string, opacity: number) => {
    if (!imageUrl) {
      return null;
    }

    return (
      <div
        style={{
          position: "absolute",
          inset: background.imageBlur > 0 ? -24 : 0,
          backgroundImage: `url("${imageUrl}")`,
          backgroundSize: "cover",
          backgroundPosition: "center",
          backgroundRepeat: "no-repeat",
          opacity,
          filter: background.imageBlur > 0 ? `blur(${background.imageBlur}px)` : undefined,
          transform: background.imageBlur > 0 ? "scale(1.04)" : undefined,
          transition: "opacity 0.4s ease",
        }}
      />
    );
  };

  return (
    <div data-cmux-app-screen="" data-cmux-app-background={background.mode} style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none", zIndex: 0 }}>
      <div style={{ position: "absolute", inset: 0, background: "var(--cmux-bg-solid)" }} />
      {background.mode === "scene" && (
        <div style={{ position: "absolute", inset: 0, opacity: background.sceneOpacity ?? 1 }}>
          <WinterNightBackground
            terminalColor={terminalColor}
            terminalOpacity={terminalColor ? background.terminalOpacity : undefined}
            sceneId={background.sceneId}
            surfacePolicy={background.surfacePolicy}
            fireworksEnabled={background.completionFireworks ?? true}
            sidebarWidth={sidebarWidth}
          />
          {background.sceneTone ? <div style={{
            position: "absolute", inset: 0, background: background.sceneTone > 0 ? "#fff" : "#000",
            opacity: Math.abs(background.sceneTone),
          }} /> : null}
        </div>
      )}
      {background.mode !== "scene" && hasVisualBackground && (
        <>
          {renderImageLayer(previousImageUrl, fadeStarted ? 0 : background.imageOpacity)}
          {renderImageLayer(
            currentImageUrl,
            previousImageUrl ? (fadeStarted ? background.imageOpacity : 0) : background.imageOpacity,
          )}
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: toneColor,
              opacity: toneOpacity,
              transition: "opacity 0.4s ease, background 0.4s ease",
            }}
          />
        </>
      )}
    </div>
  );
}
