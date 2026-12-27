export function changelogSection(changelog: string, version: string): string {
  const lines = changelog.replace(/^\uFEFF/, "").split(/\r?\n/);
  const heading = lines.findIndex((line) => /^## \[([^\]]+)\](?: - .*)?$/.exec(line)?.[1] === version);
  if (heading < 0) return "";
  let end = heading + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  return lines.slice(heading + 1, end).join("\n").trim();
}
