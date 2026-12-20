import { memo } from "react";
import type { ThemeDefinition } from "../../types";
import type { BackgroundPresetId } from "../../lib/theme/backgroundPresets";
import { normalizeHanabiSceneId } from "../../lib/hanabiScenes";
import { colorWithOpacity } from "../../lib/theme/colorPrimitives";
import type { ReadingPlan } from "../../lib/theme/readingSurfaces";
import { resolveMinimumContrastRatio } from "../../stores/compositionStore";
import { applyContrastFloor, isHexColor } from "./colorContrast";
import { SceneThumbnail } from "./SceneThumbnail";

interface SurfaceThumbnailProps {
  theme: ThemeDefinition;
  plan: ReadingPlan;
  id?: BackgroundPresetId;
  image?: string;
}

const Still = memo(SceneThumbnail);

/** The same static art and sample text under each preset, with the actual
 * surface colours. Only the wallpaper's blur radius scales with the sample. */
export function SurfaceThumbnail({ theme, plan, id, image }: SurfaceThumbnailProps) {
  const bg = plan.paint;
  const { terminal, chrome } = theme;
  const accent = ![terminal.green, terminal.foreground, terminal.background].every(isHexColor)
    ? terminal.foreground
    : applyContrastFloor(
      terminal.green, terminal.foreground, terminal.background,
      resolveMinimumContrastRatio({
        isLight: theme.colorScheme === "light",
        mediaActive: !bg.solidSurfaces && bg.mode !== "solid" && (bg.mode === "scene" || Boolean(image)),
      }),
    );
  return (
    <span className="bg-sample" data-surface-thumbnail={id} aria-hidden="true" style={{ background: chrome.background }}>
      <span className="bg-sample-art">
        {bg.mode === "scene" && <span style={{ opacity: bg.sceneOpacity ?? 1 }}>
          <Still sceneId={normalizeHanabiSceneId(bg.sceneId)} />
          {bg.sceneTone ? <span style={{ background: bg.sceneTone > 0 ? "#fff" : "#000", opacity: Math.abs(bg.sceneTone) }} /> : null}
        </span>}
        {image && (
          <>
            <img alt="" draggable={false} src={image} style={{
              opacity: bg.imageOpacity,
              filter: bg.imageBlur ? `blur(${bg.imageBlur * 0.3}px)` : undefined,
              transform: bg.imageBlur ? "scale(1.15)" : undefined,
            }} />
            <span style={{
              background: bg.wallpaperTone > 0 ? chrome.surface : "#000",
              opacity: Math.abs(bg.wallpaperTone),
            }} />
          </>
        )}
      </span>
      <span className="bg-sample-content">
        <span className="bg-terminal" style={{
          background: colorWithOpacity(terminal.background, bg.terminalOpacity),
          color: terminal.foreground,
        }}>
          <b>端末</b><span>観測データ</span><span style={{ color: accent }}>32 件を確認</span>
        </span>
        <span className="bg-chat" style={{ background: colorWithOpacity(chrome.surface, bg.panelOpacity) }}>
          <b>会話</b><span>午後の記録です。</span><span className="bg-draft">入力欄</span>
        </span>
      </span>
    </span>
  );
}
