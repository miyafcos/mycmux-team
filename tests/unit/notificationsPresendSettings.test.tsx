// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabsAndInputTab } from "../../src/components/settings/tabs/TabsAndInputTab";
import { notificationSettingsStrings } from "../../src/components/settings/settingsStrings";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useSettingsStore } from "../../src/stores/settingsStore";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useAiSettingsStore.setState({ aiEnabled: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

function render(presendReadingEnabled: boolean) {
  useSettingsStore.setState({ presendReadingEnabled, presendReadingProvider: "codex" });
  act(() => root.render(<TabsAndInputTab />));
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSettingsStore.setState({ presendReadingEnabled: false, presendReadingProvider: "claude" });
  vi.unstubAllGlobals();
});

describe("pre-send reading disclosures", () => {
  it("lists the draft, reply tail, and folder name before consent", () => {
    render(false);
    const label = [...host.querySelectorAll("label")].find(label => label.textContent === notificationSettingsStrings.presendReadingLabel);
    expect(label?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    expect(host.textContent).toContain(
      "送信前に、下書きの全文と作業フォルダ名を補助 AI に送ります。直前の返答をこのタブのものと確認できた場合は、その末尾も送ります。"
    );
    expect(host.textContent).toContain("送信先の AI の考えではありません");
    expect(host.textContent).toContain("入力欄の「このタブで切る」");
    expect(host.textContent).toContain(
      "このタブの停止設定が保存されると、別のウィンドウに移しても停止が続きます。保存に失敗したときや移動を取り消したときは、編集を続けるウィンドウで停止を確認してください。端末で Claude Code や Codex などの起動を確認すると読みを表示します。裏での実行や codex.js などの同名のプログラムも対象です。Cursor Agent だけの場合は対象外です。"
    );
  });

  it("discloses file reads alongside the selectable, saved Codex choice", () => {
    render(true);
    const option = host.querySelector<HTMLOptionElement>('option[value="codex"]')!;
    const select = option.closest("select")!;
    expect(option.disabled).toBe(false);
    expect(select.value).toBe("codex");
    expect(useSettingsStore.getState().presendReadingProvider).toBe("codex");
    const description = document.getElementById(select.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(
      "Codex を選ぶと、補助 AI はこの PC のファイルを読める状態で動きます（読み取りをすべて止める設定がないため）。"
    );
  });
});
