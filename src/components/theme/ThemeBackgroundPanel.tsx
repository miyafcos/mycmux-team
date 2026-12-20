import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, Image, MoonStar, RotateCcw, Square } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { ThemeBackgroundSettings } from "../../types";
import { appearanceStrings } from "../../lib/appearanceStrings";
import { isDefaultThemeBackground } from "../../lib/themeBackgrounds";
import { HANABI_SCENES, normalizeHanabiSceneId } from "../../lib/hanabiScenes";
import {
  clearWallpaperCache, downloadWallpaper, refreshWallpaperCache, useWallpaperCache,
} from "../../lib/wallpaperCache";
import { useThemeStore } from "../../stores/themeStore";
import { BackgroundRange } from "./BackgroundRange";
import { ScenePicker } from "./ScenePicker";
import { WallpaperPicker, pictureNames, wallpaperSize } from "./WallpaperPicker";
import { BackgroundPresetSegment } from "./BackgroundPresetSegment";

interface ThemeBackgroundPanelProps {
  background: ThemeBackgroundSettings;
  setThemeBackground: (background: Partial<ThemeBackgroundSettings>) => void;
}

const CATEGORIES = [
  { id: "solid", label: "単色", Icon: Square },
  { id: "preset", label: "壁紙", Icon: Image },
  { id: "scene", label: "場面", Icon: MoonStar },
] as const;

function sourceName(bg: ThemeBackgroundSettings): string {
  switch (bg.mode) {
    case "scene": return HANABI_SCENES.find(scene => scene.id === normalizeHanabiSceneId(bg.sceneId))!.label;
    case "image": return bg.imagePath.split(/[\\/]/).pop() || "自分の画像";
    case "preset": return pictureNames[bg.presetId] ?? bg.presetId;
    default: return "テーマの単色";
  }
}

function Celebration({ background, setThemeBackground }: ThemeBackgroundPanelProps) {
  const hint = useId();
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
    <div className="bg-fireworks">
      <label>
        <input type="checkbox" checked={background.completionFireworks ?? true} disabled={reduced || hidden}
          aria-describedby={hint} onChange={event => setThemeBackground({ completionFireworks: event.target.checked })} />
        作業完了で花火を出す
      </label>
      <small id={hint}>{reduced ? "視覚効果を減らす設定のため、動きと花火を止めています。"
        : hidden ? "塗りつぶし中は花火も隠れます。" : "変更を統合したときにも花火が上がります。"}</small>
    </div>
  );
}

export function ThemeBackgroundPanel({ background: saved, setThemeBackground }: ThemeBackgroundPanelProps) {
  const preview = useThemeStore(state => state.backgroundPreview);
  const begin = useThemeStore(state => state.previewReadableBackground);
  const cancel = useThemeStore(state => state.cancelBackgroundPreview);
  const adopt = useThemeStore(state => state.adoptBackgroundPreview);
  const reset = useThemeStore(state => state.resetThemeBackground);
  const restore = useThemeStore(state => state.restoreBackground);
  const original = useRef({
    background: saved,
    hanabiBackgroundRestore: useThemeStore.getState().themeTweaks.hanabiBackgroundRestore,
  });
  const dashboardHint = useId();
  const themeName = useThemeStore(state => state.theme.name);
  const background = preview?.background ?? saved;
  const sceneTone = Math.round((background.sceneTone ?? 0) * 100);
  const selected = background.mode === "image" ? "preset" : background.mode;
  const [browse, show] = useState(selected);
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState("");
  const cache = useWallpaperCache();
  const current = sourceName(background);
  const pending = background.mode === "preset" && !cache.paths[background.presetId];
  const failed = pending && Boolean(cache.errors[background.presetId]);
  const progress = cache.progress[background.presetId];
  const path = background.mode === "image" ? background.imagePath
    : background.mode === "preset" ? cache.paths[background.presetId] : "";
  const previewing = Boolean(preview);
  const panel = useRef<HTMLElement>(null);
  const trialAction = useRef<HTMLButtonElement>(null);
  const solidCategory = useRef<HTMLButtonElement>(null);
  const wasPreviewing = useRef(false);

  useEffect(() => { void refreshWallpaperCache(); }, []);
  useEffect(() => { show(selected); }, [selected]);
  // Closing the dialog, switching tabs or collapsing advanced settings all
  // unmount this panel. A trial must never outlive the controls to cancel it.
  useLayoutEffect(() => cancel, [cancel]);
  useLayoutEffect(() => {
    if (wasPreviewing.current !== previewing) {
      const target = trialAction.current ?? panel.current?.querySelector<HTMLButtonElement>('.bg-categories [aria-pressed="true"]');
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
      setNotice(`保存済みの壁紙を削除しました（${wallpaperSize(freed)}）。${usingPreset ? "背景を単色に戻しました。" : ""}`);
    } catch {
      setNotice("壁紙を削除できませんでした。時間をおいてもう一度お試しください。");
    } finally {
      setClearing(false);
    }
  }

  return (
    <section ref={panel} className="theme-background" aria-label="背景">
      <div className="bg-row bg-heading">
        <div className="bg-title">
          <h2>背景</h2>
          <span aria-live="polite" title={current}>{current}{failed ? "（取得失敗）" : pending ? "（取得待ち）" : ""}</span>
        </div>
        <button type="button" className="bg-link" disabled={isDefaultThemeBackground(background)}
          title={appearanceStrings.resetBackgroundTitle} onClick={() => {
            show("solid");
            reset();
            solidCategory.current?.focus();
          }}>
          <RotateCcw size={14} aria-hidden="true" />背景を初期化
        </button>
      </div>
      {previewing ? (
        <div className="bg-row bg-trial is-active">
          <span role="status"><b>読みやすい設定を試しています。</b>採用せずに閉じると元に戻ります。</span>
          <div className="bg-actions">
            <button type="button" className="bg-link" onClick={cancel}>キャンセル</button>
            <button type="button" ref={trialAction} className="bg-adopt" onClick={adopt}>採用</button>
          </div>
        </div>
      ) : !saved.surfacePolicy && (
        <div className="bg-row bg-trial">
          <div><b>今の見え方を使用中</b><p>端末と会話の背景を読みやすい濃さにし、入力欄を不透明にできます。</p></div>
          <button type="button" ref={trialAction} className="bg-link" disabled={clearing} onClick={begin}>
            読みやすい設定を試す
          </button>
        </div>
      )}
      <div className="bg-sources">
        <div className="bg-categories" role="group" aria-label="背景の候補">
          {CATEGORIES.map(({ id, label, Icon }) => (
            <button key={id} type="button" ref={id === "solid" ? solidCategory : undefined}
              aria-pressed={browse === id} onClick={() => show(id)}>
              <Icon size={15} aria-hidden="true" />{label}
            </button>
          ))}
        </div>
        {background.solidSurfaces && selected !== "solid" && browse !== "solid" && !pending ? (
          <p>塗りつぶし中です。選んだ絵は下の「背景を再び見せる」で表示できます。</p>
        ) : browse !== selected && <p>候補を選ぶと背景が切り替わります。</p>}
        {browse === "scene" && (
          <>
            <ScenePicker sceneId={background.mode === "scene" ? background.sceneId : null} onChange={setThemeBackground} />
            {background.mode === "scene" && <>
              <div className="bg-scene-adjust">
                <BackgroundRange label="場面の不透明度" min={0} max={100} value={Math.round((background.sceneOpacity ?? 1) * 100)}
                  change={value => setThemeBackground({ sceneOpacity: value / 100 })} />
                <BackgroundRange label="明るさ" min={-85} max={85} value={sceneTone}
                  change={value => setThemeBackground({ sceneTone: value / 100 })}
                  describe={sceneTone ? `${sceneTone < 0 ? "黒" : "白"}を ${Math.abs(sceneTone)}%` : "そのまま"} />
              </div>
              <Celebration background={background} setThemeBackground={setThemeBackground} />
            </>}
          </>
        )}
        {browse === "solid" && (
          <div className="bg-solid">
            <button type="button" aria-pressed={background.mode === "solid"} onClick={() => {
              if (background.mode !== "solid") setThemeBackground({ mode: "solid" });
            }}>
              <span />テーマの単色{background.mode === "solid" && <Check size={15} aria-hidden="true" />}
            </button>
            <p>「{themeName}」の背景色を使います。壁紙や場面の調整は残ります。</p>
          </div>
        )}
        {browse === "preset" && (
          <>
            {pending && !failed && (
              <div className="bg-row">
                {typeof progress === "number" ? <small>取得中 {progress}%</small>
                  : <button type="button" className="bg-link" disabled={clearing}
                      onClick={() => void downloadWallpaper(background.presetId)}>今すぐ取得</button>}
              </div>
            )}
            <WallpaperPicker key={previewing ? "trial" : "saved"}
              background={background} cache={cache} onChange={setThemeBackground} clearing={clearing}
              previewing={previewing} onClear={() => void removeDownloads()} />
          </>
        )}
        {notice && <small role="status">{notice}</small>}
      </div>
      <BackgroundPresetSegment background={background} onChange={setThemeBackground}
        undoLegacy={!original.current.background.surfacePolicy && !!saved.surfacePolicy && !previewing
          ? () => restore(original.current) : undefined}
        image={path ? convertFileSrc(path) : undefined} />
      <div className="bg-fireworks">
        <label>
          <input type="checkbox" checked={background.showOnDashboard === true} aria-describedby={dashboardHint}
            onChange={event => setThemeBackground({ showOnDashboard: event.target.checked })} />
          ダッシュボードにも背景を出す
        </label>
        <small id={dashboardHint}>会話や配置図にもメイン画面と同じ背景を表示します。濃さは「会話とパネル」で調整できます。</small>
      </div>
    </section>
  );
}
