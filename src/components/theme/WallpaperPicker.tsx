import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, Download, TriangleAlert } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { ThemeBackgroundSettings } from "../../types";
import { appearanceStrings } from "../../lib/appearanceStrings";
import { DEFAULT_THEME_BACKGROUND, THEME_BACKGROUND_PRESETS } from "../../lib/themeBackgrounds";
import { downloadWallpaper, formatCacheSize, wallpaperCardState, type WallpaperCache } from "../../lib/wallpaperCache";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import { backgroundSlider } from "./backgroundSlider";
import { SettingRow, SettingSegmented, SettingSlider } from "../settings/SettingControls";

type Patch = (values: Partial<ThemeBackgroundSettings>) => void;

interface WallpaperPickerProps {
  background: ThemeBackgroundSettings;
  onChange: Patch;
  cache: WallpaperCache;
  onClear: () => void;
  clearing: boolean;
  previewing: boolean;
}

const TONES = [
  { value: "all", label: "すべて" }, { value: "dark", label: "暗め" },
  { value: "mid", label: "中間" }, { value: "bright", label: "明るめ" },
] as const;
const PHOTO_DEFAULTS = {
  imageOpacity: DEFAULT_THEME_BACKGROUND.imageOpacity,
  imageBlur: DEFAULT_THEME_BACKGROUND.imageBlur,
  wallpaperTone: DEFAULT_THEME_BACKGROUND.wallpaperTone,
};
export const pictureNames: Record<string, string> = {
  dark_city: "夜の街", jellyfish: "クラゲ", koi: "鯉", leafy: "木の葉", red_rock: "赤い岩山", thanksgiving: "秋の実り",
  marble: "大理石", pink_city: "夕映えの街", snowy: "雪山", winter: "冬景色", pride: "虹色",
};

export function wallpaperSize(bytes: number) {
  return formatCacheSize(bytes).replace(" KB", " キロバイト").replace(" MB", " メガバイト");
}

// The native command returns diagnostic text, sometimes with a URL or file
// path. Explain the failure here while keeping the original in the cache.
function downloadMessage(reason: string) {
  if (reason.startsWith("Could not reach")) return "壁紙の配信元に接続できません。接続を確認してください。";
  if (reason.startsWith("The wallpaper download was interrupted")) {
    return "通信が途切れました。接続を確認してから、もう一度お試しください。";
  }
  if (reason.startsWith("The wallpaper pack rejected")) return "配信先から画像を取得できません。時間をおいてお試しください。";
  if (reason.startsWith("The wallpaper is larger")) return "画像が大きすぎるため、保存できません。";
  if (reason.startsWith("Downloaded wallpaper")) {
    return "画像の内容を確認できなかったため、保存していません。";
  }
  if (reason.startsWith("Could not create") || reason.startsWith("Could not save") || reason.startsWith("Could not read")) {
    return "画像を保存できません。空き容量と保存先をご確認ください。";
  }
  return "時間をおいてもう一度お試しください。";
}

export function WallpaperFailure({ id, reason, clearing, retry }: {
  id: string; reason: string; clearing: boolean; retry: () => void;
}) {
  return <div role="alert" className="cmux-set-message">
    <span><b>{appearanceStrings.failed(pictureNames[id] ?? id)}</b> {downloadMessage(reason)}</span>
    <button type="button" className="cmux-set-opener" disabled={clearing} onClick={retry}>{appearanceStrings.retry}</button>
  </div>;
}

/** The three picture adjustments: the screen follows the drag, the value is saved on release. */
function PhotoControls({ bg, set }: { bg: ThemeBackgroundSettings; set: Patch }) {
  const drag = useThemeStore(state => state.dragPreview?.background);
  const slider = (label: string, key: keyof typeof PHOTO_DEFAULTS, scale: number, min: number, max: number,
    format: (value: number) => string) => {
    const read = (background: ThemeBackgroundSettings) => Math.round(background[key] * scale);
    const committed = read(bg);
    return (
      <SettingSlider label={label} value={read(drag ?? bg)} min={min} max={max}
        initial={Math.round(PHOTO_DEFAULTS[key] * scale)} format={format}
        {...backgroundSlider(key, committed, set, scale)} />
    );
  };
  return <div className="bg-photo">
    {slider(appearanceStrings.photoOpacity, "imageOpacity", 100, 0, 100, value => `${value}%`)}
    {slider(appearanceStrings.photoBlur, "imageBlur", 1, 0, 32, value => `${value} px`)}
    {slider(appearanceStrings.brightness, "wallpaperTone", 100, -85, 85, String)}
    <div className="cmux-set-message">
      <button type="button" className="cmux-set-opener" onClick={() => set(PHOTO_DEFAULTS)}>{appearanceStrings.photoReset}</button>
    </div>
  </div>;
}

export function WallpaperPicker({
  background: bg, onChange, cache, clearing, previewing, onClear,
}: WallpaperPickerProps) {
  const warningId = useId();
  const [tone, filter] = useState<(typeof TONES)[number]["value"]>("all");
  const [query, search] = useState("");
  const [typing, type] = useState(false);
  const [path, edit] = useState(bg.imagePath);
  const [error, report] = useState("");
  const [picking, pick] = useState(false);
  const intent = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => () => { intent.current++; }, []);
  useEffect(() => { edit(bg.imagePath); }, [bg.imagePath]);

  const options = THEME_BACKGROUND_PRESETS.filter(item =>
    (tone === "all" || tone === item.tone)
    && `${pictureNames[item.id]} ${item.label} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  // The active wallpaper already has a persistent retry beside the background row.
  const failed = THEME_BACKGROUND_PRESETS.filter(item => cache.errors[item.id]
    && !(bg.mode === "preset" && item.id === bg.presetId && !cache.paths[item.id]));
  const needsDownload = options.some(item => wallpaperCardState(item.id, cache) === "notDownloaded");

  // Both the native picker and a download can return after a newer choice,
  // reset, cancellation, theme switch, hydration or unmount. Cache completed
  // downloads as usual but never apply an obsolete result to the next view.
  function beginSelection() {
    const current = ++intent.current;
    const before = displayedBackground(useThemeStore.getState());
    report("");
    return () => current === intent.current && before === displayedBackground(useThemeStore.getState());
  }

  async function apply(presetId: string) {
    const isCurrent = beginSelection();
    const available = cache.paths[presetId] || await downloadWallpaper(presetId);
    if (available && isCurrent()) onChange({ mode: "preset", presetId });
  }

  async function applyFile(input: string, isCurrent = beginSelection()) {
    const imagePath = input.trim();
    if (!imagePath || imagePath.length > 2048 || /[\r\n]/.test(input)) {
      report("画像ファイルの場所を2048文字以内の1行で入力してください。");
      return;
    }
    try {
      const image = new Image();
      image.src = convertFileSrc(imagePath);
      await image.decode();
      if (isCurrent()) onChange({ mode: "image", imagePath });
    } catch {
      if (isCurrent()) report("画像を読み込めません。ファイルの場所を確認するか、別の画像を選んでください。");
    }
  }

  async function choose() {
    const isCurrent = beginSelection();
    pick(true);
    try {
      const result = await open({
        multiple: false, directory: false,
        filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
      });
      if (isCurrent() && typeof result === "string") await applyFile(result, isCurrent);
    } catch {
      if (isCurrent()) report("画像を開けませんでした。ファイルを選び直してください。");
    } finally {
      pick(false);
    }
  }

  const downloaded = Object.keys(cache.paths).length;
  const pending = Object.keys(cache.progress).length > 0;
  return <>
    <div className="bg-filters">
      <SettingSegmented label={appearanceStrings.wallpaperTones} value={tone} options={TONES} onChange={filter} />
      <input ref={searchInput} type="search" aria-label={appearanceStrings.wallpaperSearch}
        placeholder={appearanceStrings.wallpaperSearch} value={query} onChange={event => search(event.target.value)} />
      <button type="button" className="cmux-set-opener" onClick={() => void choose()} disabled={picking || clearing}>
        {appearanceStrings.ownImage}
      </button>
      <button type="button" className="cmux-set-opener" aria-expanded={typing} onClick={() => type(!typing)}>
        {appearanceStrings.imagePath}
      </button>
    </div>
    {typing && <div className="bg-file">
      <input type="text" aria-label={appearanceStrings.imagePathField} value={path}
        onChange={event => { ++intent.current; edit(event.target.value); report(""); }}
        onPaste={event => {
          if (/[\r\n]/.test(event.clipboardData.getData("text"))) {
            event.preventDefault();
            report("画像ファイルの場所は1行ずつ入力してください。");
          }
        }}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !clearing) {
            event.preventDefault();
            void applyFile(path);
          } }} />
      <button type="button" className="cmux-set-opener" disabled={!path.trim() || clearing}
        onClick={() => void applyFile(path)}>{appearanceStrings.apply}</button>
    </div>}
    {error && <p className="cmux-set-message" role="alert">{error}</p>}
    <div className="bg-results">
      <span role="status">{options.length ? appearanceStrings.wallpaperCount(options.length) : appearanceStrings.wallpaperNone}</span>
      {needsDownload && <span>{appearanceStrings.wallpaperDownloadLegend}</span>}
      {!options.length && (
        <button type="button" className="cmux-set-opener" onClick={() => {
          filter("all");
          search("");
          searchInput.current?.focus();
        }}>{appearanceStrings.wallpaperClearFilter}</button>
      )}
    </div>
    <div className="bg-wallpapers">
      {options.map(preset => {
        const state = wallpaperCardState(preset.id, cache);
        const name = pictureNames[preset.id] ?? preset.label;
        const active = bg.mode === "preset" && bg.presetId === preset.id;
        const downloading = state === "downloading";
        const failedHere = active && state === "failed" && !cache.paths[preset.id];
        return <button type="button" key={preset.id} data-wallpaper-id={preset.id} data-wallpaper-state={state}
          disabled={clearing || downloading || failedHere}
          aria-label={failedHere ? name : name + ({ downloaded: "", downloading: "を取得中", failed: "を再試行", notDownloaded: "をダウンロード" })[state]}
          aria-pressed={active} onClick={() => void apply(preset.id)}>
          <img alt="" src={preset.thumbnailUrl} loading="lazy" draggable={false} decoding="async" />
          <span className="bg-choice-name">
            {active && <Check className="bg-check" size={16} strokeWidth={3} aria-hidden="true" />}
            {name}
          </span>
          {!failedHere && state !== "downloaded" && <span className="bg-badge">{downloading ? `${cache.progress[preset.id]}%` :
            state === "failed" ? <TriangleAlert size={12} /> : <Download size={12} />}</span>}
        </button>;
      })}
    </div>
    {failed.map(preset => <WallpaperFailure key={preset.id} id={preset.id} reason={cache.errors[preset.id]}
      clearing={clearing} retry={() => void apply(preset.id)} />)}
    {!bg.solidSurfaces && (bg.mode === "image" || (bg.mode === "preset" && cache.paths[bg.presetId]))
      && <PhotoControls bg={bg} set={onChange} />}
    <SettingRow name={appearanceStrings.stored}
      note={previewing ? appearanceStrings.storedRemoveTrying
        : appearanceStrings.storedSummary(downloaded, formatCacheSize(cache.totalBytes))}>
      <button type="button" className="cmux-set-opener" aria-describedby={downloaded ? warningId : undefined}
        disabled={clearing || !downloaded || pending || previewing} onClick={onClear}>
        {appearanceStrings.storedRemove}
      </button>
    </SettingRow>
    {downloaded > 0 && <p className="cmux-set-message" id={warningId}>{appearanceStrings.storedRemoveTitle}</p>}
  </>;
}
