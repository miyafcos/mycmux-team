// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({
  show: vi.fn(async () => {}), setFocus: vi.fn(async () => {}), unminimize: vi.fn(async () => {}),
  close: null as null | ((event: { preventDefault: () => void }) => void),
  destroyed: null as null | (() => void), unlisten: vi.fn(),
  listen: vi.fn(), once: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
import { cancelAppConfirmations, confirm } from "../../src/lib/appConfirmation";
function buttons() { return [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")]; }
beforeEach(() => {
  vi.clearAllMocks();
  native.show.mockResolvedValue(undefined);
  native.close = native.destroyed = null;
  native.listen.mockImplementation(async (_name, handler) => { native.close = handler; return native.unlisten; });
  native.once.mockImplementation(async (_name, handler) => { native.destroyed = handler; return native.unlisten; });
});
afterEach(() => { cancelAppConfirmations(); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("app confirmation state", () => {
  it("keeps native window confirmation and alert calls out of the webview sources", () => {
    const calls: string[] = [];
    function scan(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) scan(path);
        else if (/\.[cm]?[jt]sx?$/.test(entry.name)
          && /\bwindow\s*\.\s*(?:confirm|alert)\s*\(/.test(readFileSync(path, "utf8"))) calls.push(path);
      }
    }
    scan("src");
    expect(calls).toEqual([]);
  });

  it("stays pending indefinitely without freezing JS or approving", async () => {
    vi.useFakeTimers();
    let settled = false;
    const answer = confirm("<script>literal</script>", { title: "Question", okLabel: "Continue", cancelLabel: "Cancel" });
    void answer.then(() => { settled = true; });
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("<script>literal</script>");
    expect(document.querySelector("script")).toBeNull();
    expect(document.activeElement).toBe(buttons()[0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    buttons()[1].click();
    await expect(answer).resolves.toBe(true);
  });
  it("scrolls all 45 tab names inside the dialog, with keyboard access and both actions outside the list", async () => {
    const closingTabs = Array.from({ length: 45 }, (_, index) => `<tab-${index}>（Codex）`);
    const answer = confirm("未送信の下書きがあります。", { closingTabs, cancelLabel: "戻る", okLabel: "閉じる" });
    const panel = document.querySelector<HTMLElement>("[role=dialog]")!;
    const list = panel.querySelector<HTMLUListElement>("ul")!;
    expect(Array.from(list.children, row => row.textContent)).toEqual(closingTabs);
    expect(list.querySelector("tab-0")).toBeNull();
    expect(panel.style.maxHeight).toContain("100vh");
    expect(panel.style.overflow).toBe("hidden");
    expect(panel.style.flexDirection).toBe("column");
    expect(list.style.overflowY).toBe("auto");
    expect(list.previousElementSibling?.textContent).toContain("未送信");
    expect(list.nextElementSibling?.querySelectorAll("button")).toHaveLength(2);
    expect(buttons().map(button => button.textContent)).toEqual(["戻る", "閉じる"]);
    Object.defineProperties(list, { clientHeight: { value: 120 }, scrollHeight: { value: 900 } });
    const tab = (shiftKey: boolean) => document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", shiftKey, bubbles: true, cancelable: true,
    }));
    expect(document.activeElement).toBe(buttons()[0]);
    tab(true);
    expect(document.activeElement).toBe(list);
    tab(false);
    expect(document.activeElement).toBe(buttons()[0]);
    buttons()[0].click();
    await expect(answer).resolves.toBe(false);
  });
  it.each([33, 45])("lets only the %i names shrink before the title, warning and actions", count => {
    const closingTabs = Array.from({ length: count }, (_, i) => `タブ ${i}`);
    void confirm("稼働中のタブが 4 個あります。\n未送信の下書きがあります。閉じると消えます。", {
      title: "mycmux を終了します", closingTabs,
    });
    const panel = document.querySelector<HTMLElement>("[role=dialog]")!;
    expect(panel.style.display).toBe("flex");
    for (const fixed of panel.querySelectorAll<HTMLElement>("h2, p, div")) {
      expect(fixed.style.flexShrink).toBe("0");
    }
    const list = panel.querySelector("ul")!;
    expect(list.style.minHeight).toMatch(/^0(px)?$/);
    expect(list.style.flexShrink).toBe("1");
    expect(list.style.overflowY).toBe("auto");
    expect(document.activeElement).toBe(buttons()[0]);
  });
  it("Esc declines and restores background properties and focus", async () => {
    const origin = document.createElement("button"); origin.textContent = "Origin";
    origin.setAttribute("aria-hidden", "false"); document.body.append(origin); origin.focus();
    const answer = confirm("Keep the wording", { okLabel: "Yes", cancelLabel: "No" });
    expect(origin.hasAttribute("inert")).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons()[1]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await expect(answer).resolves.toBe(false);
    expect(origin.hasAttribute("inert")).toBe(false);
    expect(origin.getAttribute("aria-hidden")).toBe("false");
    expect(document.activeElement).toBe(origin);
  });
  it("queues independent requests and cancels all on pagehide", async () => {
    const first = confirm("First");
    const second = confirm("Second");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    buttons()[1].click();
    await expect(first).resolves.toBe(true);
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Second");
    const third = confirm("Third");
    window.dispatchEvent(new Event("pagehide"));
    await expect(second).resolves.toBe(false);
    await expect(third).resolves.toBe(false);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(cancelAppConfirmations()).toBe(false);
  });
  it.each(["main", "mycmux-w2"])("foregrounds %s and treats native close as No", async (_label) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const answer = confirm("Question");
    await Promise.resolve();
    expect(native.show).toHaveBeenCalledOnce();
    expect(native.setFocus).toHaveBeenCalledOnce();
    const preventDefault = vi.fn();
    native.close?.({ preventDefault });
    await expect(answer).resolves.toBe(false);
    expect(native.listen).toHaveBeenCalledWith("tauri://close-requested", expect.any(Function));
    expect(preventDefault).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(native.unlisten).toHaveBeenCalledTimes(2);
  });
  it.each([[true, 1], [undefined, 0]])("brings a minimized window back only for a question about closing it (%s)", async (restoreWindow, times) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const answer = confirm("Question", { restoreWindow });
    expect(native.unminimize).toHaveBeenCalledTimes(times);
    buttons()[0].click();
    await expect(answer).resolves.toBe(false);
  });
  it("does not wait for a hung show API before displaying or cancelling", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    native.show.mockReturnValueOnce(new Promise(() => {}));
    const first = confirm("Unresponsive window API");
    const second = confirm("Queued");
    native.destroyed?.();
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
  });
});
