import { useEffect, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";

import { localFileTimes, revealPathInExplorer, type LocalFileTime } from "../../lib/ipc";
import { isDirectoryLikeUri, resolveTextLocalPathLinks, type LocalFilePathLinkMatch } from "../terminal/terminalLinkProvider";
import { LinkButton, useDashboardLinkActions, type DashboardLinkContext } from "./DashboardLinkedText";
import { dashboardStrings } from "./dashboardStrings";
import "./MadeFiles.css";

// Things a person opens and reads. Program code and settings files stay out.
const MADE_FILE_SUFFIX = /\.(?:docx?|rtf|odt|pdf|txt|md|xlsx?|xlsm|csv|tsv|pptx?|key|html?|png|jpe?g|gif|webp|svg|bmp|tiff?|ai|eps|psd|indd|idml|mp4|mov|m4v|webm|mp3|wav|m4a|zip|7z)$/i;
const SHOWN = 5;
// The command takes no more than this.
const MAX_CANDIDATES = 64;
const CACHE_MAX_ENTRIES = 200;
const REPLY_GRACE_MS = 10_000;
// A slow drive can answer after the command stopped waiting, so ask again later.
const EMPTY_TTL_MS = 60_000;

type FileTimes = LocalFileTime & { createdAt?: number | null; modifiedAt?: number | null };
type MadeFile = { path: string; name: string };
type Candidate = MadeFile & { key: string; at: number };
type Entry = { files: MadeFile[] | null; pending: Promise<MadeFile[]> | null; emptyUntil: number; expanded: boolean };

// The transcript mounts a row again each time it scrolls into view.
const cache = new Map<string, Entry>();

export function clearMadeFilesCache(): void {
  cache.clear();
}

function plainPath(uri: string): string {
  if (!/^file:\/\//i.test(uri)) return uri;
  const path = uri.replace(/^file:\/\//i, "").replace(/^\/([a-z]:)/i, "$1");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function sameFileKey(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").replace(/^\/([a-z])\//i, "$1:/").split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/").normalize("NFC").toLowerCase();
}

function candidate(uri: string, at: number): Candidate | null {
  if (isDirectoryLikeUri(uri)) return null;
  const path = plainPath(uri);
  const name = path.split(/[\\/]/).pop() ?? "";
  return MADE_FILE_SUFFIX.test(name) ? { path, name, key: sameFileKey(path), at } : null;
}

function bareNameText(text: string, matches: readonly LocalFilePathLinkMatch[]): string {
  // Keep offsets so a later bare name still sorts after the path.
  let bare = "", start = 0;
  for (const match of matches) {
    if (!/[\\/]/.test(match.text)) continue;
    bare += text.slice(start, match.index) + "\n".repeat(match.endIndex - match.index);
    start = match.endIndex;
  }
  return (bare + text.slice(start)).normalize("NFC").toLowerCase();
}

/** Whether the text before a name ends with the folder of the file, whole or from some folder down. */
function endsWithFolder(before: string, folder: string): boolean {
  const text = before.replace(/\\/g, "/");
  let same = 0;
  while (same < folder.length && same < text.length && text[text.length - 1 - same] === folder[folder.length - 1 - same]) same++;
  const rest = text.slice(0, text.length - same);
  return same === folder.length ? !/[a-z0-9._~/:-]$/.test(rest)
    : folder[folder.length - 1 - same] === "/" && !/[\p{L}\p{M}\p{N}._~/:-]$/u.test(rest);
}

/** Where the reply names the file as a whole word, alone or after its own folder, or -1. */
function nameIndex(haystack: string, path: string): number {
  // The link resolver does not take every path for one: a home folder on a Mac stays in this text.
  const full = path.replace(/\\/g, "/").normalize("NFC").toLowerCase();
  const folder = full.slice(0, full.lastIndexOf("/") + 1), wanted = full.slice(folder.length);
  let found = -1;
  // Markdown may escape the underscores of a file name.
  for (const spelling of [wanted, wanted.replace(/_/g, "\\_")]) {
    for (let at = haystack.indexOf(spelling); at >= 0; at = haystack.indexOf(spelling, at + 1)) {
      const before = haystack.slice(0, at);
      if (/[\\/]$/.test(before) ? !endsWithFolder(before, folder) : /[\p{L}\p{M}\p{N}._~-]$/u.test(before)) continue;
      // Japanese prose can follow the extension, but a second suffix belongs to a longer name.
      const after = haystack.slice(at + spelling.length);
      if (/^(?:[a-z\p{N}_~\\/-]|[\p{L}\p{M}\p{N}_~-]*\.[a-z0-9])/u.test(after)) continue;
      if (found < 0 || at < found) found = at;
      break;
    }
  }
  return found;
}

function writtenPath(path: string, cwd: string | null): string | null {
  if (/^(?:[a-z]:[\\/]|[\\/]|file:\/\/)/i.test(path)) return path;
  if (!cwd) return null;
  return `${cwd.replace(/[\\/]$/, "")}${cwd.includes("\\") ? "\\" : "/"}${path}`;
}

async function findMadeFiles(
  text: string, written: readonly string[], cwd: string | null, since: number, until: number | null,
): Promise<MadeFile[]> {
  // Neither mark can be part of a Windows file name; on screen Markdown consumes them.
  // Swapping one character for one keeps the positions.
  const matches = await resolveTextLocalPathLinks(text.replace(/[*|]/g, "\n"), cwd ?? undefined);
  const candidates = matches.map((match) => candidate(match.activationUri, match.index));
  const names = written.length ? bareNameText(text, matches) : "";
  for (const target of written) {
    const path = writtenPath(target, cwd);
    const found = path ? candidate(path, 0) : null;
    if (!found) continue;
    const at = nameIndex(names, found.path);
    if (at >= 0) candidates.push({ ...found, at });
  }
  const seen = new Set<string>();
  const unique = candidates
    .filter((item): item is Candidate => item !== null)
    .sort((left, right) => left.at - right.at)
    .filter((item) => !seen.has(item.key) && Boolean(seen.add(item.key)))
    .slice(0, MAX_CANDIDATES);
  if (!unique.length) return [];
  const times: FileTimes[] = await localFileTimes(unique.map((item) => item.path));
  const end = until === null ? Infinity : until + REPLY_GRACE_MS;
  const inTurn = (at: number | null | undefined) => at != null && at >= since && at <= end;
  const made = new Set(times
    .filter((time) => inTurn(time.createdAt) || inTurn(time.modifiedAt ?? time.changedAt))
    .map((time) => time.path));
  return unique
    .filter((item) => made.has(item.path))
    .map(({ path, name }) => ({ path, name }));
}

function lookUp(key: string, find: () => Promise<MadeFile[]>): Promise<MadeFile[]> {
  const entry: Entry = cache.get(key) ?? { files: null, pending: null, emptyUntil: 0, expanded: false };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);

  // A remount can reuse the expanded list while it checks for moved or deleted files.
  if (entry.pending) return entry.pending;
  if (entry.files?.length === 0 && entry.emptyUntil > Date.now()) return Promise.resolve(entry.files);
  entry.pending = find().then((files) => {
    entry.pending = null;
    entry.files = files;
    if (!files.length) entry.emptyUntil = Date.now() + EMPTY_TTL_MS;
    return files;
  }, () => {
    if (cache.get(key) === entry) cache.delete(key);
    return [];
  });
  return entry.pending;
}

export type MadeFilesProps = {
  /** The whole final reply. */
  text: string;
  /** Targets of the tools that wrote files during the turn. */
  written: readonly string[];
  cwd: string | null;
  /** Start of the turn in Unix milliseconds. */
  since: number | null;
  /** End of the reply in Unix milliseconds, when recorded. */
  until?: number | null;
  /** The same context the links in the reply get, so a name opens the same way. */
  context?: DashboardLinkContext | null;
};

export function MadeFiles({ text, written, cwd, since, until = null, context = null }: MadeFilesProps) {
  const key = since === null ? null : JSON.stringify([since, until, cwd, written, text]);
  const [loaded, setLoaded] = useState<{ key: string; files: MadeFile[] } | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const focusMore = useRef(false);
  const { activate, feedback, startPress } = useDashboardLinkActions(text, context);

  useEffect(() => {
    if (key === null || since === null) return;
    let active = true;
    void lookUp(key, () => findMadeFiles(text, written, cwd, since, until)).then((files) => {
      if (active) setLoaded({ key, files });
    });
    return () => { active = false; };
    // The key holds every input; `written` may be a new array on each render.
  }, [key]);

  const entry = key === null ? undefined : cache.get(key);
  const files = key === null ? [] : entry?.files ?? (loaded?.key === key ? loaded.files : []);
  const expanded = key !== null && (expandedKey === key || Boolean(entry?.expanded));

  useEffect(() => {
    if (!expanded || !focusMore.current) return;
    focusMore.current = false;
    list.current?.querySelectorAll("a")[SHOWN]?.focus();
  }, [expanded]);

  if (!files.length) return null;

  const reveal = (path: string) => {
    const screen = startPress();
    void revealPathInExplorer(path).catch((error) => screen.fail(error));
  };
  const hidden = expanded ? 0 : Math.max(0, files.length - SHOWN);

  return <div className="cmux-made-files" data-livebrief-interactive="true">
    <div className="cmux-made-files-title">{dashboardStrings.madeFilesTitle(files.length)}</div>
    <ul ref={list}>
      {files.slice(0, files.length - hidden).map((file) => <li key={file.path}>
        <LinkButton title={file.path} onActivate={() => void activate("path", file.path)}>{file.name}</LinkButton>
        <button type="button" className="cmux-made-files-reveal" aria-label={dashboardStrings.madeFilesReveal} title={dashboardStrings.madeFilesReveal} onClick={() => reveal(file.path)}>
          <span>{dashboardStrings.madeFilesReveal}</span>
          <FolderOpen size={14} aria-hidden="true" />
        </button>
      </li>)}
    </ul>
    {hidden ? <button type="button" className="cmux-made-files-more" onClick={(event) => {
      // A keyboard press has no click count; its focus would vanish with this button.
      focusMore.current = event.detail === 0;
      if (entry) entry.expanded = true;
      setExpandedKey(key);
    }}>{dashboardStrings.madeFilesMore(hidden)}</button> : null}
    <div className="cmux-made-files-feedback">{feedback}</div>
  </div>;
}
