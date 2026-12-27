import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { readEditableArtifact, saveEditableArtifact } from "../../src/lib/ipc";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

it("labels Markdown as source even when the first characters look like HTML", async () => {
  const source = "C:/shared/report.md";
  const preview = "C:/test/sessions/test-session/artifacts/previews/report-preview.html";
  const text = "<!-- keep -->\r\n\r\n# Next\r\n- one\r\n- two\r\n";
  await saveEditableArtifact(source, "markdown", text, preview);
  expect(invoke).toHaveBeenCalledWith("save_editable_artifact", {
    sourcePath: source, sourceKind: "markdown", content: text, markdownInput: "source", previewPath: preview,
  });
});

it("editor merge restores the verbatim local drive spelling after tab normalization", async () => {
  const normalized = "//?/C:/docs/plan.md";
  const native = "\\\\?\\C:\\docs\\plan.md";
  await readEditableArtifact(normalized);
  expect(invoke).toHaveBeenLastCalledWith("read_editable_artifact", { sourcePath: native });
  await saveEditableArtifact(normalized, "markdown", "# Next");
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ sourcePath: native }));
  // Let the backend reject device paths without converting them to ordinary shares.
  for (const path of ["//?/UNC/host/share/a.md", "//./C:/docs/a.md"]) {
    await readEditableArtifact(path);
    expect(invoke).toHaveBeenLastCalledWith("read_editable_artifact", { sourcePath: path });
  }
});

it("sends revision zero even without an mtime and leaves both checks off a confirmed overwrite", async () => {
  await saveEditableArtifact("C:/a.md", "markdown", "change", undefined, undefined, 0);
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ expectedSourceRevision: 0 }));

  await saveEditableArtifact("C:/a.md", "markdown", "change");
  const args = vi.mocked(invoke).mock.lastCall![1];
  expect(args).not.toHaveProperty("expectedSourceRevision");
  expect(args).not.toHaveProperty("expectedMtimeMs");
});

it("hands back the file the draft came from, also for a confirmed overwrite", async () => {
  const identity = "\\\\server\\docs\\a.md";
  await saveEditableArtifact("X:/a.md", "markdown", "change", undefined, undefined, undefined, identity);
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ expectedSourceIdentity: identity }));
  await saveEditableArtifact("X:/a.md", "markdown", "change");
  expect(vi.mocked(invoke).mock.lastCall![1]).not.toHaveProperty("expectedSourceIdentity");
});

it("keeps the tab's UNC spelling for both editor actions", async () => {
  const path = "//fileserver.example.test/share/doc.html";
  await readEditableArtifact(path);
  expect(invoke).toHaveBeenLastCalledWith("read_editable_artifact", { sourcePath: path });
  await saveEditableArtifact(path, "html", "<p>Edited</p>");
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ sourcePath: path }));
});

it("editor R2 supplies the observed modification time to the save command", async () => {
  await saveEditableArtifact("C:/a.md", "markdown", "change", undefined, 43);
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ expectedMtimeMs: 43 }));
});
