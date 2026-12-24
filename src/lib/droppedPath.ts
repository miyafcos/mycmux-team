// Native drops supply absolute paths. Backslashes in POSIX names are literal.
const windowsPath = /^(?:[A-Za-z]:[\\/]|\\\\)/;

export function normalizeDroppedPath(path: string): string {
  return windowsPath.test(path) ? path.replace(/\\/g, "/") : path;
}
