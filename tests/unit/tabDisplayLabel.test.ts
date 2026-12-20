import { describe, expect, it } from "vitest";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";

describe("pane display priority", () => {
  const tab = { label: "toolx-test-1", labelSource: "ai" as const, displayName: "検査", sessionId: "s", cwd: "C:\\toolx\\work", agentId: "shell-starter" };
  const volatile = { s: { processTitle: "process" } };
  it("prioritizes user labels, then display names, control labels, process and folder", () => {
    expect(getTabDisplayLabel({ ...tab, labelSource: "user" }, true, {}, volatile)).toBe("toolx-test-1");
    expect(getTabDisplayLabel(tab, true, {}, volatile)).toBe("検査");
    expect(getTabDisplayLabel({ ...tab, displayName: undefined }, true, {}, volatile)).toBe("toolx-test-1");
    expect(getTabDisplayLabel({ ...tab, label: undefined, displayName: undefined }, true, {}, volatile)).toBe("process");
    expect(getTabDisplayLabel({ ...tab, label: "", displayName: undefined })).toBe("work");
    expect(getTabDisplayLabel({ ...tab, label: undefined, displayName: undefined }, false)).toBe("work");
  });
  it("distinguishes the picker from the shell it opened without overriding a name", () => {
    const picker = { type: "launcher" as const, agentId: "shell-starter" };
    const terminal = { ...picker, type: "terminal" as const, launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } };
    expect(getTabDisplayLabel(picker)).toBe("起動先を選択");
    expect(getTabDisplayLabel(terminal)).toBe("端末");
    expect(getTabDisplayLabel({ ...terminal, label: "確認用", labelSource: "user" })).toBe("確認用");
    expect(getTabDisplayLabel({ ...terminal, cwd: "D:/作業" })).toBe("作業");
  });
  it("never changes input control fields", () => {
    const before = structuredClone(tab);
    getTabDisplayLabel(tab);
    expect(tab).toEqual(before);
  });
});
