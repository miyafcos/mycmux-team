import { isLocalDocumentPath, localLinkDrives } from "./ipc";

const volumePath = /^(?:file:\/\/)?\/Volumes(?:\/|$)/i;

let localDrivesInFlight: Promise<string> | undefined;

function driveLetter(path: string): string | undefined {
  const drive = /^(?:file:\/\/\/|\\\\\?\\)?([a-z])(?::|%3a)(?:[\\/]|%2f|%5c)|^(?:file:\/\/)?\/([a-z])\//i.exec(path);
  return drive ? (drive[1] ?? drive[2]).toUpperCase() : undefined;
}

// Share concurrent lookups only. A drive can be remapped between previews.
export function localDrivesForPaths(paths: readonly string[]): Promise<string> | undefined {
  if (typeof navigator === "undefined" || !/^Win/i.test(navigator.platform) || !paths.some(driveLetter)) return;
  localDrivesInFlight ??= localLinkDrives().catch(() => "").finally(() => {
    localDrivesInFlight = undefined;
  });
  return localDrivesInFlight;
}

export function isSharedDocumentPath(path: string, drives: string | undefined): boolean {
  const drive = driveLetter(path);
  return Boolean((drive && drives !== undefined && !drives.includes(drive))
    || (!drive && /^[\\/]{2}/.test(path))
    || volumePath.test(path));
}

// Only an opened document may query the mount or follow a link to a share.
// Terminal links stay unprobed.
export async function isSharedHtmlPreview(path: string): Promise<boolean> {
  return !(await isLocalDocumentPath(path).catch(() => false));
}
