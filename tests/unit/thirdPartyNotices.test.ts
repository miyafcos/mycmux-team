import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");

it("names the bundled crates, Python and the phone server", () => {
  // A crate copied into the tree is shipped inside the app, so it needs its own section.
  for (const folder of readdirSync("src-tauri/vendor")) {
    const [, name, version] = /^(.+)-([\d.]+)$/.exec(folder)!;
    expect(notices).toContain(`## ${name} (`);
    expect(notices).toContain(version);
  }
  const python = /^PYTHON_VERSION = "([\d.]+)"/m.exec(readFileSync("scripts/fetch_pocket_bundle.py", "utf8"))![1];
  expect(notices).toContain("## Python (PSF License Agreement)");
  expect(notices).toContain(python);
  expect(notices).toContain("## ポケット");
});

it("ships the licences of the parts built into the Mac Python", () => {
  const script = readFileSync("scripts/fetch_pocket_bundle.py", "utf8");
  const [, major, minor] = /^PYTHON_VERSION = "(\d+)\.(\d+)/m.exec(script)!;
  expect(notices).toContain(`lib/python${major}.${minor}/LICENSE.txt`);
  expect(notices).toContain("LICENSE.parts.txt");
  expect(script).toContain('destination / "LICENSE.parts.txt"');
  // The copy has to be taken again with a new Python build.
  const release = /^PBS_RELEASE = "(\d+)"/m.exec(script)![1];
  const parts = readFileSync("scripts/python_macos_licenses.txt", "utf8");
  expect(parts).toContain(`release ${release}`);
  for (const name of ["openssl-3", "libffi", "liblzma", "expat", "mpdecimal", "zstd"]) {
    expect(parts).toContain(`===== ${name} =====`);
  }
});
