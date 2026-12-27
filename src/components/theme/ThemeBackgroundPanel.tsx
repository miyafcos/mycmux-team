import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ThemeBackgroundSettings } from "../../types";
import { appearanceStrings } from "../../lib/appearanceStrings";
import { normalizeHanabiSceneId } from "../../lib/hanabiScenes";
import {
  clearWallpaperCache, downloadWallpaper, refreshWallpaperCache, useWallpaperCache,
} from "../../lib/wallpaperCache";
import { useThemeStore } from "../../stores/themeStore";
import {
  SettingDetail, SettingOpener, SettingRow, SettingSegmented, SettingSlider, SettingSwitch,
} from "../settings/SettingControls";
import { ScenePicker } from "./ScenePicker";
import { backgroundSlider } from "./backgroundSlider";
import { WallpaperFailure, WallpaperPicker, pictureNames, wallpaperSize } from "./WallpaperPicker";
import { BackgroundPresetSegment } from "./BackgroundPresetSegment";
import "./appearance.css";

interface ThemeBackgroundPanelProps {
  background: ThemeBackgroundSettings;
  setThemeBackground: (background: Partial<ThemeBackgroundSettings>) => void;
}

type Source = "solid" | "preset" | "scene";

const SOURCES = [
  { value: "solid", label: appearanceStrings.sourceSolid },
  { value: "preset", label: appearanceStrings.sourceWallpaper },
  { value: "scene", label: appearanceStrings.sourceScene },
] as const;

function Celebration({ background, setThemeBackground }: ThemeBackgroundPanelProps) {
  const [reduced, setReduced] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!query) return;
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const hidden = background.solidSurfaces;
  return (
    <SettingRow name={appearanceStrings.fireworks} note={reduced ? appearanceStrings.fireworksReduced
      : hidden ? appearanceStrings.fireworksHidden : appearanceStrings.fireworksNote}>
      <SettingSwitch label={appearanceStrings.fireworks} checked={background.completionFireworks ?? true}
        disabled={reduced || hidden} onChange={checked => setThemeBackground({ completionFireworks: checked })} />
    </SettingRow>
  );
}

/** Scene opacity and brightness: the screen follows the drag, the value is saved on release. */
function SceneSliders({ background, setThemeBackground }: ThemeBackgroundPanelProps) {
  const drag = useThemeStore(state => state.dragPreview?.background);
  const slider = (label: string, key: "sceneOpacity" | "sceneTone", min: number, max: number, initial: number,
    format: (value: number) => string) => {
    const read = (bg: ThemeBackgroundSettings) => Math.round((bg[key] ?? initial / 100) * 100);
    const committed = read(background);
    return (
      <SettingSlider label={label} value={read(drag ?? background)} min={min} max={max} initial={initial} format={format}
        {...backgroundSlider(key, committed, setThemeBackground)} />
    );
  };
  return (
    <div className="bg-scene-adjust">
      {slider(appearanceStrings.sceneOpacity, "sceneOpacity", 0, 100, 100, value => `${value}%`)}
      {slider(appearanceStrings.brightness, "sceneTone", -85, 85, 0, String)}
    </div>
  );
}

export function ThemeBackgroundPanel({ background: saved, setThemeBackground }: ThemeBackgroundPanelProps) {
  const preview = useThemeStore(state => state.backgroundPreview);
  const begin = useThemeStore(state => state.previewReadableBackground);
  const cancel = useThemeStore(state => state.cancelBackgroundPreview);
  const adopt = useThemeStore(state => state.adoptBackgroundPreview);
  const restore = useThemeStore(state => state.restoreBackground);
  const original = useRef({
    background: saved,
    hanabiBackgroundRestore: useThemeStore.getState().themeTweaks.hanabiBackgroundRestore,
  });
  const listId = useId();
  const background = preview?.background ?? saved;
  const selected: Source = background.mode === "image" ? "preset" : background.mode;
  const [browse, show] = useState<Source>(selected);
  const [open, setOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState("");
  const cache = useWallpaperCache();
  const pending = background.mode === "preset" && !cache.paths[background.presetId];
  const failed = pending && Boolean(cache.errors[background.presetId]);
  const progress = cache.progress[background.presetId];
  const painted = background.mode === "scene" || (background.mode === "image" ? Boolean(background.imagePath)
    : background.mode === "preset" && !pending);
  const previewing = Boolean(preview);
  const undoable = !original.current.background.surfacePolicy && !!saved.surfacePolicy && !previewing;
  const panel = useRef<HTMLDivElement>(null);
  const trialAction = useRef<HTMLButtonElement>(null);
  const wasPreviewing = useRef(false);

  useEffect(() => { void refreshWallpaperCache(); }, []);
  useEffect(() => { show(selected); }, [selected]);
  // Closing the dialog or switching settings screens unmounts this panel.
  // A trial must never outlive the controls to cancel it.
  useLayoutEffect(() => cancel, [cancel]);
  useLayoutEffect(() => {
    if (wasPreviewing.current !== previewing) {
      const target = trialAction.current ?? panel.current?.querySelector<HTMLButtonElement>('.cmux-set-seg [aria-pressed="true"]');
      target?.focus();
      wasPreviewing.current = previewing;
    }
    if (!previewing) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const dialogs = document.querySelectorAll(".cmux-overlay-panel[role=dialog]:not(.is-closing)");
      if (dialogs.length && !dialogs[dialogs.length - 1].contains(panel.current)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [previewing, cancel]);

  async function removeDownloads() {
    setClearing(true);
    setNotice("");
    try {
      const freed = await clearWallpaperCache();
      const usingPreset = useThemeStore.getState().themeTweaks.background.mode === "preset";
      if (usingPreset) setThemeBackground({ mode: "solid", imagePath: "" });
      setNotice(appearanceStrings.wallpaperRemoved(wallpaperSize(freed), usingPreset));
    } catch {
      setNotice(appearanceStrings.wallpaperRemoveFailed);
    } finally {
      setClearing(false);
    }
  }

  // Solid and scenes are ready at once; a wallpaper only when it is on disk,
  // otherwise it is picked (and downloaded) from the list.
  function pickSource(source: Source) {
    show(source);
    setOpen(source !== "solid");
    if (source === selected) return;
    if (source !== "preset") setThemeBackground({ mode: source });
    else if (cache.paths[background.presetId]) setThemeBackground({ mode: "preset" });
  }

  const name = pictureNames[background.presetId] ?? background.presetId;
  return (
    <div ref={panel} className="theme-background" role="group" aria-label={appearanceStrings.background}>
      <SettingRow name={appearanceStrings.backgroundPicture} note={appearanceStrings.backgroundPictureNote}>
        <SettingSegmented label={appearanceStrings.backgroundPicture} value={browse} options={SOURCES} onChange={pickSource} />
        {browse !== "solid" && (
          <SettingOpener open={open} controls={listId} onToggle={() => {
            show(selected);
            setOpen(!open);
          }}>{appearanceStrings.choose}</SettingOpener>
        )}
      </SettingRow>
      {failed ? (
        <WallpaperFailure id={background.presetId} reason={cache.errors[background.presetId]}
          clearing={clearing} retry={() => void downloadWallpaper(background.presetId)} />
      ) : pending && (
        <div className="cmux-set-message" aria-live="polite">
          <span>{appearanceStrings.pending(name)}</span>
          {typeof progress === "number" ? <span>{appearanceStrings.downloading(progress)}</span>
            : <button type="button" className="cmux-set-opener" disabled={clearing}
                onClick={() => void downloadWallpaper(background.presetId)}>{appearanceStrings.downloadNow}</button>}
        </div>
      )}
      {notice && <p className="cmux-set-message" role="status">{notice}</p>}
      {open && browse !== "solid" && (
        <SettingDetail id={listId}>
          {browse === "scene" ? (
            <>
              <ScenePicker sceneId={background.mode === "scene" ? normalizeHanabiSceneId(background.sceneId) : null}
                onChange={setThemeBackground} />
              {background.mode === "scene" && <SceneSliders background={background} setThemeBackground={setThemeBackground} />}
            </>
          ) : (
            <WallpaperPicker key={previewing ? "trial" : "saved"}
              background={background} cache={cache} onChange={setThemeBackground} clearing={clearing}
              previewing={previewing} onClear={() => void removeDownloads()} />
          )}
        </SettingDetail>
      )}
      <BackgroundPresetSegment background={background} available={painted} onChange={setThemeBackground} />
      <SettingRow name={appearanceStrings.dashboard} note={appearanceStrings.dashboardNote} off={background.mode === "solid"}>
        <SettingSwitch label={appearanceStrings.dashboard} checked={background.showOnDashboard === true}
          onChange={checked => setThemeBackground({ showOnDashboard: checked })} />
      </SettingRow>
      {background.mode === "scene" && <Celebration background={background} setThemeBackground={setThemeBackground} />}
      {(previewing || !saved.surfacePolicy || undoable) && (
        <div className="bg-trial">
          <SettingRow name={appearanceStrings.readable}
            note={previewing ? <span role="status">{appearanceStrings.readableTrying}</span> : appearanceStrings.readableNote}>
            {previewing ? (
              <>
                <button type="button" className="cmux-set-opener" onClick={cancel}>{appearanceStrings.cancel}</button>
                <button type="button" ref={trialAction} className="cmux-set-opener" onClick={adopt}>
                  {appearanceStrings.readableAdopt}
                </button>
              </>
            ) : undoable ? (
              <button type="button" className="cmux-set-opener" onClick={() => restore(original.current)}>
                {appearanceStrings.undo}
              </button>
            ) : (
              <button type="button" ref={trialAction} className="cmux-set-opener" disabled={clearing} onClick={begin}>
                {appearanceStrings.readableTry}
              </button>
            )}
          </SettingRow>
        </div>
      )}
    </div>
  );
}
