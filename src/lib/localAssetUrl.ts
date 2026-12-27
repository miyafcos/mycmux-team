import { convertFileSrc } from "@tauri-apps/api/core";

// A leading \\?\ or //?/ in front of a drive letter (extended-length path).
const EXTENDED_DRIVE_PREFIX = /^[\\/]{2}\?[\\/](?=[A-Za-z]:[\\/])/;

// convertFileSrc() encodes the whole path as ONE URL segment (every "/" becomes "%2F"),
// so a relative reference inside the page (img/a.png, clips/a.mp4) resolves against the
// host root and is not found. Keeping "/" literal and encoding each segment separately is
// equivalent for the backend: tauri's asset protocol percent-decodes the whole request path
// after the leading "/" (tauri-2.10.3 src/protocol/asset.rs lines 35-37), so both forms
// decode to the same file path, and relative references now resolve inside the folder.
export function folderAwareAssetUrl(path: string, convert: (path: string) => string = convertFileSrc): string {
  const prefix = convert("");
  if (!prefix.endsWith("/")) return convert(path);
  try {
    new URL(prefix);
  } catch {
    return convert(path);
  }
  // dunce::canonicalize keeps \\?\ for long and reserved-name paths (src-tauri/src/commands/artifact/mod.rs 186-190), and the TS stores turn it into //?/.
  const unprefixed = path.replace(EXTENDED_DRIVE_PREFIX, "");
  let normalized: string;
  if (/^[A-Za-z]:[\\/]/.test(unprefixed)) normalized = unprefixed.replace(/\\/g, "/");
  else if (/^\/(?!\/)/.test(path)) normalized = path;
  else {
    // Keep the share root in one segment so it cannot become the URL host.
    const unc = /^\/\/([^/\s?:*"<>|]+)\/([^/?:*"<>|]+)\/(.*)$/.exec(path.replace(/\\/g, "/"));
    if (!unc || /^\.+$/.test(unc[1]) || /^(?:\.+|pipe|mailslot|ipc\$)$/i.test(unc[2])) return convert(path);
    const share = encodeURIComponent("//" + unc[1] + "/" + unc[2]);
    return prefix + share + "/" + unc[3].split("/").map(encodeURIComponent).join("/");
  }
  // A POSIX path starts with an empty segment: write it as %2F so the URL has no "//" after the host.
  const encoded = normalized.split("/").map(encodeURIComponent).join("/");
  return prefix + (encoded.startsWith("/") ? "%2F" + encoded.slice(1) : encoded);
}
