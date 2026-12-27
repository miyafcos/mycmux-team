// Native drops supply absolute paths. Backslashes in POSIX names are literal.
const windowsPath = /^(?:[A-Za-z]:[\\/]|\\\\)/;

export function normalizeDroppedPath(path: string): string {
  return windowsPath.test(path) ? path.replace(/\\/g, "/") : path;
}

export function needsShellQuoting(name: string): boolean {
  return /[$`"“”„]|\\$/.test(name);
}

/**
 * A dropped path as one shell word. Double quotes, which every shell takes, unless
 * the name holds something bash or PowerShell would run or expand inside them.
 * `plain` writes that usual form; the input boxes escape backslashes, a terminal does not.
 * `cmd` does not take single quotes as quoting, and runs nothing inside double quotes.
 */
export function quoteDroppedPath(
  path: string, plain: (name: string) => string = name => `"${name}"`, cmd = false,
): string {
  const name = normalizeDroppedPath(path);
  if (cmd || !needsShellQuoting(name)) return plain(name);
  // Single quotes keep the rest as plain text. PowerShell also ends them at the curly
  // quotes, so every run of single quotes goes into double quotes instead.
  return name.split(/(['‘’‚‛]+)/)
    .map((part, index) => index % 2 ? `"${part}"` : part && `'${part}'`)
    .join("");
}
