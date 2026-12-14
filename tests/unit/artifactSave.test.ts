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
  // Remote and device spellings must still go unchanged to the common rejection check.
  for (const path of ["//?/UNC/host/share/a.md", "//./C:/docs/a.md", "//host/share/a.md"]) {
    await readEditableArtifact(path);
    expect(invoke).toHaveBeenLastCalledWith("read_editable_artifact", { sourcePath: path });
  }
});

it("editor R2 supplies the observed modification time to the save command", async () => {
  await saveEditableArtifact("C:/a.md", "markdown", "change", undefined, 43);
  expect(invoke).toHaveBeenLastCalledWith("save_editable_artifact", expect.objectContaining({ expectedMtimeMs: 43 }));
});
