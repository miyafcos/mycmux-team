import { ExternalLink, FolderOpen } from "lucide-react";
import { DashboardIconButton } from "./DashboardUi";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { open } from "@tauri-apps/plugin-shell";
import { homeDir } from "@tauri-apps/api/path";

import { openPathWithDefaultApp, previewArtifactUriForSessionV2, revealPathInExplorer, type PreviewArtifactInfo } from "../../lib/ipc";
import { ARTIFACT_EXTENSION_PATTERN } from "../../lib/artifactSourceKind";
import { usePaneMetadataStore, useWorkspaceLayoutStore, useWorkspaceListStore } from "../../stores/workspaceStore";
import {
  HTTP_LINK_REGEX,
  isArtifactPreviewUri,
  isDirectoryLikeUri,
  resolveDirectoryOnClick,
  resolveVersionedFileOnClick,
  resolveTextLocalPathLinks,
  type ResolvedLocalPathLinkMatch,
} from "../terminal/terminalLinkProvider";
import { dashboardStrings } from "./dashboardStrings";

export type DashboardLinkContext = {
  workspaceId: string;
  paneId: string;
  sessionId: string;
  cwd?: string;
  canPreviewInternally: boolean;
  openInDashboardPreview?: (info: PreviewArtifactInfo) => void;
};

type TextLinkMatch = {
  kind: "path" | "url";
  text: string;
  index: number;
  endIndex: number;
  uri: string;
  checkDirectoryOnClick?: boolean;
  fallbackName?: string;
};

// A link label can hide a program, shortcut, or installer. Check the effective
// suffix before choosing any action, including the fallback from a preview.
const PROGRAM_SUFFIX = /\.(?:exe|bat|cmd|com|pif|scr|cpl|msc|ps1|psm1|py|pyw|pyz|vbs|vbe|js|jse|wsf|wsh|msi|msp|msix|hta|reg|lnk|url|jar|app|command|sh|scpt|scptd|applescript|workflow|pkg|mpkg|webloc)$/i;

function pathInFolder(folder: string, name: string): string {
  const separator = /[\\/]$/.test(folder) ? "" : folder.includes("\\") ? "\\" : "/";
  return folder + separator + name;
}

function linkedPath(uri: string): string {
  const path = uri.replace(/%([a-f0-9]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return path.replace(/[\s\\/.+,;:)\]}＋]+$/, "");
}

// These open in one click. Any other kind may start a program that the list above
// does not know, so the user chooses between opening it and showing where it is.
// Not here on purpose: .jsx runs in Adobe apps, and macOS runs a script without an extension.
const ONE_CLICK_NAME = new RegExp(String.raw`(?:\.(?:${[
  ARTIFACT_EXTENSION_PATTERN,
  "rtf|tex|rst|jtdc?|od[tspg]|pages|numbers|epub|eml|msg",
  "csv|tsv|jsonl?|ya?ml|toml|xml|ini|cfg|conf|srt|vtt",
  "png|jpe?g|gif|webp|bmp|tiff?|heic|avif|ico|svg|psd|ai|eps|indd|idml",
  "mp3|m4a|wav|aac|flac|ogg|mp4|m4v|mov|avi|mkv|webm|wmv",
  "zip|7z|rar|tar|t?gz|lzh",
  "css|scss|tsx?|vue|rs|go|java|kt|swift|cc?|cpp|h|hpp|cs|sql|diff|patch|ipynb",
].join("|")})|(?:^|[\\/])Makefile)$`, "i");

function hasTextSelection(): boolean {
  const selection = window.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim());
}

function findHttpLinks(text: string): TextLinkMatch[] {
  const regex = new RegExp(HTTP_LINK_REGEX.source, "gi");
  const matches: TextLinkMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text))) {
    matches.push({
      kind: "url",
      text: match[0],
      index: match.index,
      endIndex: match.index + match[0].length,
      uri: match[0],
    });
  }
  return matches;
}

function combineMatches(
  paths: readonly ResolvedLocalPathLinkMatch[],
  text: string,
  linksEnabled: boolean,
): TextLinkMatch[] {
  if (!linksEnabled) return [];
  const pathMatches = paths.map((match) => ({
    kind: "path" as const,
    text: match.text,
    index: match.index,
    endIndex: match.endIndex,
    uri: match.activationUri,
    checkDirectoryOnClick: match.checkDirectoryOnClick,
    fallbackName: match.fallbackName,
  }));
  return [...pathMatches, ...findHttpLinks(text)]
    .sort((left, right) => left.index - right.index || right.endIndex - left.endIndex)
    .reduce<TextLinkMatch[]>((selected, match) => {
      const previous = selected[selected.length - 1];
      if (!previous || previous.endIndex <= match.index) selected.push(match);
      return selected;
    }, []);
}

export function LinkButton({
  children,
  onActivate,
  title,
}: {
  children: ReactNode;
  onActivate: () => void;
  title?: string;
}) {
  const activate = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (hasTextSelection()) return;
    onActivate();
  }, [onActivate]);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onActivate();
  }, [onActivate]);
  return <a href="#" title={title} className="cmux-dashboard-content-link" onClick={activate} onKeyDown={onKeyDown}>{children}</a>;
}

// The choices and the error of one press. `at` is where its link is in the text.
type LinkFeedback = { at: number | null; uri: string | null; error: string | null };
const NO_FEEDBACK: LinkFeedback = { at: null, uri: null, error: null };

export function useDashboardLinkActions(text: string, context: DashboardLinkContext | null) {
  const [shown, setShown] = useState(NO_FEEDBACK);
  // Checks and opens can finish out of order. Only the latest press may show anything.
  const latest = useRef(0);
  const openOrReloadHtmlPreviewPane = useWorkspaceLayoutStore((state) => state.openOrReloadHtmlPreviewPane);

  const liveCwd = usePaneMetadataStore((state) => context ? state.metadata[context.sessionId]?.cwd : undefined);
  const cwd = useWorkspaceListStore((state) => {
    if (liveCwd || !context) return liveCwd;
    const pane = state.workspaces.find((workspace) => workspace.id === context.workspaceId)
      ?.panes.find((item) => item.id === context.paneId);
    const tab = pane?.tabs.find((item) => item.sessionId === context.sessionId);
    return tab?.cwd || context.cwd || (tab ? pane?.cwd : undefined);
  });

  useEffect(() => {
    // A press still waiting was made in the text or folder that is gone.
    latest.current += 1;
    setShown(NO_FEEDBACK);
  }, [cwd, text]);

  /** How the press with this number changes what is on screen. */
  const screenFor = useCallback((press: number) => {
    const update = (change: Partial<LinkFeedback>) => {
      if (press === latest.current) setShown((current) => ({ ...current, ...change }));
    };
    const fail = (error: unknown, change?: Partial<LinkFeedback>) =>
      update({ ...change, error: dashboardStrings.pathActionFailed(String(error)) });
    return { update, fail };
  }, []);

  const startPress = useCallback((at: number | null = null) => {
    const press = ++latest.current;
    setShown({ ...NO_FEEDBACK, at });
    return screenFor(press);
  }, [screenFor]);

  const openFile = useCallback((uri: string, screen: ReturnType<typeof screenFor>) => {
    screen.update({ error: null });
    void openPathWithDefaultApp(uri)
      .then(() => screen.update({ uri: null }))
      .catch((error) => screen.fail(error, { uri }));
  }, []);

  const activate = useCallback(async (kind: TextLinkMatch["kind"], target: string, checkDirectory = false, fallbackName?: string, at?: number) => {
    const screen = startPress(at);
    if (fallbackName) target = await resolveVersionedFileOnClick(target, fallbackName);
    if (kind === "path" && PROGRAM_SUFFIX.test(linkedPath(target))) {
      screen.update({ uri: target });
      return;
    }
    const uri = checkDirectory ? await resolveDirectoryOnClick(target) : target;
    if (kind === "path" && isDirectoryLikeUri(uri)) {
      void Promise.resolve(revealPathInExplorer(uri)).catch(error => screen.fail(error));
      return;
    }
    if (kind === "path" && !ONE_CLICK_NAME.test(linkedPath(uri))) {
      screen.update({ uri });
      return;
    }
    const fallback = () => {
      if (kind === "path") openFile(uri, screen);
      else void Promise.resolve(open(uri)).catch(error => screen.fail(error));
    };
    const previewable = isArtifactPreviewUri(uri);
    if (!context?.canPreviewInternally || (kind === "path" && !previewable)) {
      fallback();
      return;
    }
    void previewArtifactUriForSessionV2(context.sessionId, uri)
      .then((info) => {
        if (previewable && context.openInDashboardPreview) context.openInDashboardPreview(info);
        else openOrReloadHtmlPreviewPane(context.workspaceId, context.paneId, info);
      })
      .catch(fallback);
  }, [context, openFile, openOrReloadHtmlPreviewPane, startPress]);

  const fileActionUri = shown.uri;
  // Choices on screen always belong to the latest press.
  const reveal = (uri: string, screen: ReturnType<typeof screenFor>) => {
    void revealPathInExplorer(uri)
      .then(() => screen.update({ uri: null }))
      .catch((error) => screen.fail(error));
  };
  const feedback = <>
    {fileActionUri ? <span className="cmux-dashboard-path-actions" data-livebrief-interactive="true">
      <DashboardIconButton icon={ExternalLink} label={dashboardStrings.pathActionOpenDefault} onClick={() => openFile(fileActionUri, screenFor(latest.current))} />
      <DashboardIconButton icon={FolderOpen} label={dashboardStrings.pathActionReveal} onClick={() => {
        const screen = screenFor(latest.current);
        screen.update({ error: null });
        reveal(fileActionUri, screen);
      }} />
    </span> : null}
    {shown.error ? <span className="cmux-dashboard-path-action-error" role="alert" style={{ color: "var(--status-error)" }}>{shown.error}</span> : null}
  </>;
  return { activate, cwd, feedback, shownAt: shown.at, startPress };
}

export function DashboardLinkedText({
  text,
  context = null,
  linksEnabled = true,
}: {
  text: string;
  context?: DashboardLinkContext | null;
  linksEnabled?: boolean;
}) {
  const [paths, setPaths] = useState<readonly ResolvedLocalPathLinkMatch[]>([]);
  // The choices and the errors are about one link. After the last one, they would seem to be about that.
  const { activate, cwd, feedback, shownAt } = useDashboardLinkActions(text, context);
  useEffect(() => {
    setPaths((current) => current.length ? [] : current);
    if (!linksEnabled) return;
    let active = true;
    void resolveTextLocalPathLinks(text, cwd).then((resolved) => {
      if (active) setPaths(resolved);
    }).catch(() => {
      if (active) setPaths([]);
    });
    return () => { active = false; };
  }, [cwd, linksEnabled, text]);

  const matches = useMemo(() => combineMatches(paths, text, linksEnabled), [linksEnabled, paths, text]);
  const content: ReactNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (cursor < match.index) content.push(<Fragment key={`text-${cursor}`}>{text.slice(cursor, match.index)}</Fragment>);
    content.push(
      <LinkButton
        key={`link-${match.index}-${match.endIndex}`}
        title={match.text}
        onActivate={() => {
          const target = match.kind === "path" && cwd && !/[\\/]/.test(match.text) && !isDirectoryLikeUri(match.uri)
            ? pathInFolder(cwd.trim(), match.text) : match.uri;
          void activate(match.kind, target, match.checkDirectoryOnClick, match.fallbackName, match.index);
        }}
      >
        {match.kind === "path" ? match.text.replace(/\\/g, "/").split("/").filter(Boolean).pop() || match.text : match.text}
      </LinkButton>,
    );
    if (match.index === shownAt) content.push(<Fragment key="feedback">{feedback}</Fragment>);
    cursor = match.endIndex;
  }
  if (cursor < text.length) content.push(<Fragment key={`text-${cursor}`}>{text.slice(cursor)}</Fragment>);

  return <>
    {content}
    {matches.some(match => match.index === shownAt) ? null : feedback}
  </>;
}

export function DashboardUrlLink({
  url,
  children,
  context = null,
}: {
  url: string;
  children: ReactNode;
  context?: DashboardLinkContext | null;
}) {
  const { activate, cwd, feedback, startPress } = useDashboardLinkActions(url, context);
  const openLink = () => {
    // A Markdown destination already has exact boundaries, even for "my report.md"
    // and "Makefile". Never search its words for a shorter, unrelated path.
    const openTarget = (path: string) => void activate("path", path, /[\\/][^\\/.]+$/.test(path));
    const fromFolder = (folder: string, name: string) => {
      openTarget(pathInFolder(folder, name.replace(/%20/gi, " ")));
    };
    if (/^(?:[a-z]:[\\/]|[\\/]|file:\/\/)/i.test(url)) {
      openTarget(url);
    } else if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(url)) {
      void activate("url", url);
    } else if (/^~[\\/]/.test(url)) {
      void homeDir().then(home => fromFolder(home, url.slice(2)))
        .catch(error => startPress().fail(error));
    } else if (cwd && url) {
      fromFolder(cwd, url);
    } else {
      startPress().fail("ファイルの場所を確認してください。");
    }
  };
  return <><LinkButton title={url} onActivate={openLink}>{children}</LinkButton>{feedback}</>;
}
