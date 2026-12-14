import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Download, FolderOpen, Search, TriangleAlert } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { ThemeBackgroundSettings } from "../../types";
import { DEFAULT_THEME_BACKGROUND, THEME_BACKGROUND_PRESETS } from "../../lib/themeBackgrounds";
import { downloadWallpaper, formatCacheSize, wallpaperCardState, type WallpaperCache } from "../../lib/wallpaperCache";
import { displayedBackground, useThemeStore } from "../../stores/themeStore";
import { BackgroundRange } from "./BackgroundRange";

type Patch = (values: Partial<ThemeBackgroundSettings>) => void;

interface WallpaperPickerProps {
  background: ThemeBackgroundSettings;
  onChange: Patch;
  cache: WallpaperCache;
  onClear: () => void;
  clearing: boolean;
  previewing: boolean;
}

const TONES = [["all", "すべて"], ["dark", "暗め"], ["mid", "中間"], ["bright", "明るめ"]] as const;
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

function PhotoControls({ bg, set }: { bg: ThemeBackgroundSettings; set: Patch }) {
  const tone = Math.round(bg.wallpaperTone * 100);
  return <details className="bg-detail">
    <summary><ChevronDown size={14} />壁紙の調整</summary>
    <BackgroundRange label="画像の不透明度" min={0} max={100} value={Math.round(bg.imageOpacity * 100)} change={v => set({ imageOpacity: v / 100 })} />
    <BackgroundRange label="画像のぼかし" min={0} max={32} unit=" ピクセル" value={Math.round(bg.imageBlur)} change={v => set({ imageBlur: v })} />
    <BackgroundRange label="色調" min={-85} max={85} value={tone} change={v => set({ wallpaperTone: v / 100 })}
      describe={tone ? `${tone < 0 ? "黒" : "テーマ色"}を ${Math.abs(tone)}%` : "そのまま"} />
    <button type="button" className="bg-link" onClick={() => set(PHOTO_DEFAULTS)}>壁紙の調整だけ戻す</button>
  </details>;
}

export function WallpaperPicker({
  background: bg, onChange, cache, clearing, previewing, onClear,
}: WallpaperPickerProps) {
  const [tone, filter] = useState<string>("all");
  const [query, search] = useState("");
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
  const failed = THEME_BACKGROUND_PRESETS.filter(item => cache.errors[item.id]);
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
      <div role="group" aria-label="壁紙の明るさ">
        {TONES.map(([id, label]) => <button key={id} type="button" aria-pressed={tone === id}
          onClick={() => filter(id)}>{label}</button>)}
      </div>
      <label><Search size={14} aria-hidden="true" /><input ref={searchInput} type="search" aria-label="壁紙を検索" placeholder="壁紙を検索"
        value={query} onChange={event => search(event.target.value)} /></label>
    </div>
    <div className="bg-results">
      <span role="status">{options.length ? `壁紙 ${options.length} 件` : "該当する壁紙がありません。"}</span>
      {needsDownload && <small><Download size={13} aria-hidden="true" /> 矢印のある壁紙は選ぶとダウンロードします。</small>}
      {!options.length && (
        <button type="button" className="bg-link" onClick={() => {
          filter("all");
          search("");
          searchInput.current?.focus();
        }}>絞り込みを解除</button>
      )}
    </div>
    <div className="bg-wallpapers">
      {options.map(preset => {
        const state = wallpaperCardState(preset.id, cache);
        const name = pictureNames[preset.id] ?? preset.label;
        const active = bg.mode === "preset" && bg.presetId === preset.id;
        const downloading = state === "downloading";
        return <button type="button" key={preset.id} data-wallpaper-id={preset.id} data-wallpaper-state={state}
          disabled={clearing || downloading}
          aria-label={name + ({ downloaded: "", downloading: "を取得中", failed: "を再試行", notDownloaded: "をダウンロード" })[state]}
          aria-pressed={active} onClick={() => void apply(preset.id)}>
          <img alt="" src={preset.thumbnailUrl} loading="lazy" draggable={false} decoding="async" />
          <span className="bg-choice-name">
            {active && <Check className="bg-check" size={16} strokeWidth={3} aria-hidden="true" />}
            {name}
          </span>
          {state !== "downloaded" && <span className="bg-badge">{downloading ? `${cache.progress[preset.id]}%` :
            state === "failed" ? <TriangleAlert size={12} /> : <Download size={12} />}</span>}
        </button>;
      })}
    </div>
    {failed.map(preset => <div role="alert" key={preset.id} className="bg-row">
      <span><b>{pictureNames[preset.id]}（取得失敗）</b> {downloadMessage(cache.errors[preset.id])}</span>
      <button type="button" className="bg-link" disabled={clearing} onClick={() => void apply(preset.id)}>再試行</button>
    </div>)}
    <div className="bg-file">
      <button type="button" className="bg-link" onClick={() => void choose()} disabled={picking || clearing}>
        <FolderOpen size={15} />自分の画像を選ぶ
      </button>
      <details className="bg-detail"><summary><ChevronDown size={14} />画像の場所を入力</summary>
        <div className="bg-row">
          <input type="text" aria-label="画像ファイルの場所" value={path} onChange={event => { ++intent.current; edit(event.target.value); report(""); }}
            onPaste={event => {
              if (/[\r\n]/.test(event.clipboardData.getData("text"))) {
                event.preventDefault();
                report("画像ファイルの場所は1行ずつ入力してください。");
              }
            }}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && !clearing) {
                event.preventDefault();
                void applyFile(path);
              } }} />
          <button type="button" className="bg-link" disabled={!path.trim() || clearing} onClick={() => void applyFile(path)}>適用</button>
        </div>
      </details>
    </div>
    {error && <span role="alert">{error}</span>}
    {!bg.solidSurfaces && (bg.mode === "image" || (bg.mode === "preset" && cache.paths[bg.presetId]))
      && <PhotoControls bg={bg} set={onChange} />}
    <details className="bg-detail">
      <summary><ChevronDown size={14} />保存済みの壁紙 <span>{downloaded} 件（{wallpaperSize(cache.totalBytes)}）</span></summary>
      <small>保存済みの全件が対象です。使用中の壁紙を削除すると単色に戻ります。</small>
      {previewing && <small>壁紙の削除は、見え方の試用を終えてから行えます。</small>}
      <button type="button" className="bg-link" disabled={clearing || !downloaded || pending || previewing} onClick={onClear}>
        ダウンロード済みの壁紙を削除
      </button>
    </details>
  </>;
}
