import { afterEach, expect, it, vi } from "vitest";

// C3f1 stage review, round 2, F1B2-13: the plugin that loads the pinned base trees is built by vitest.config.ts
// for the whole unit project, so it must not ask Git anything until a virtual module is first resolved: a copy
// of the sources without .git can then collect and run the tests that never use the base trees.
const git = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("node:child_process", () => ({
  execFileSync: (file: string, args: string[]) => {
    git.calls.push([file, ...args]);
    return args[0] === "ls-tree" ? "src/lib/ipc.ts\nsrc/lib/sample.ts\n" : "";
  },
}));
const { narrowBasePlugin, NARROW_BASE, NARROW_CANDIDATE } = await import("../helpers/narrowBasePlugin");

afterEach(() => { git.calls.length = 0; });

// This file needs no Git history, unlike the tests that import the base trees; the release finds those by
// the written prefix, so the ids are put together here.
const virtual = (tree: "base" | "merge") => `codex-${tree}:src/lib/sample`;

type Hook = (this: unknown, id: string) => unknown;

it("F1B2-13 asks Git nothing when the plugin is built or an ordinary module is resolved", () => {
  const plugin = narrowBasePlugin();
  expect(git.calls).toEqual([]);
  expect((plugin.resolveId as Hook).call({}, "src/lib/sample")).toBeUndefined();
  expect((plugin.resolveId as Hook).call({}, "react")).toBeUndefined();
  expect(git.calls).toEqual([]);
});

it("F1B2-13 lists the tree of a base only when a virtual module of that base is first resolved, once", () => {
  const plugin = narrowBasePlugin();
  const resolve = (id: string) => (plugin.resolveId as Hook).call({}, id);
  const listed = () => git.calls.filter(call => call[1] === "ls-tree").map(call => call[call.length - 1]);
  expect(String(resolve(virtual("base")))).toContain("/__codex_narrow_base__/src/lib/sample.ts");
  expect(listed()).toEqual([NARROW_BASE]);
  resolve(virtual("base"));
  expect(listed()).toEqual([NARROW_BASE]);
  resolve(virtual("merge"));
  expect(listed()).toEqual([NARROW_BASE, NARROW_CANDIDATE]);
});
