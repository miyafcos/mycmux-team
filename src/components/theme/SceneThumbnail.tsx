import { useEffect, useRef } from "react";
import type { HanabiSceneId } from "../../types/theme";
import { watchArtPalette } from "../../lib/hanabiArtwork";
import { illustrationFor, isIllustration, normalizeHanabiSceneId, usesReadingRegions } from "../../lib/hanabiScenes";
import { createHanabiScene } from "../../lib/hanabiScenery";
import { createNightFireworks } from "../../lib/hanabiScene";
import { paintNightStill, paintWinterNight, paintNightFireworks } from "../../lib/hanabiCanvas";

/** Give the skyline and foreground room to read at 124 px. The gallery uses
 * the same still in all three surface samples, even when motion is reduced. */
export function SceneThumbnail({ sceneId = "winter-night" }: { sceneId?: HanabiSceneId }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const id = normalizeHanabiSceneId(sceneId);
  useEffect(() => {
    const canvas = ref.current, ctx = canvas?.getContext("2d", { alpha: false });
    if (!canvas || !ctx) return;
    const illustrated = isIllustration(id);
    canvas.style.objectPosition = illustrated ? "center" : "center bottom";
    const draw = (lightSky: boolean) => {
      const full = usesReadingRegions(id) || id === "onsen-autumn";
      const width = illustrated ? 960 : 720, height = illustrated ? 600 : full ? 450 : 540;
      const scene = createHanabiScene(id, width, height, undefined, { lightSky });
      const still = document.createElement("canvas"); still.width = width; still.height = height;
      const stillCtx = still.getContext("2d", { alpha: false });
      const frame = document.createElement("canvas"); frame.width = width; frame.height = height;
      const frameCtx = frame.getContext("2d", { alpha: false });
      if (!stillCtx || !frameCtx) return;
      paintNightStill(stillCtx, scene);
      paintWinterNight(frameCtx, scene, 1800, still, [], true);
      if (illustrated || id === "summer-seaside") {
        const burst = createNightFireworks("done", width, height, 0, 42, {}, id)[0];
        paintNightFireworks(frameCtx, scene, 1800, illustrated
          ? [{ ...burst, x: 648, y: 183, radius: 76, color: illustrationFor(id).accent }]
          : [{ ...burst, x: 326, y: 222, radius: 103, color: "#f2cc8f" },
            { ...burst, x: 501, y: 262, radius: 69, color: "#ff969b" }]);
      }
      ctx.imageSmoothingEnabled = true;
      const top = full ? 0 : 90;
      ctx.drawImage(frame, 0, top, width, height - top, 0, 0, 240, 150);
    };
    if (illustrated && "lightSky" in illustrationFor(id)) return watchArtPalette(canvas, draw);
    draw(false);
  }, [id]);
  return <canvas ref={ref} width={240} height={150} aria-hidden="true" data-scene-thumbnail={id}
    style={{ display: "block", width: "100%", height: "100%", objectFit: "cover",
      imageRendering: "pixelated" }} />;
}
