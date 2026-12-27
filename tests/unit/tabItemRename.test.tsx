// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import TabItem from "../../src/components/layout/TabItem";

it("wraps the count and actions together and keeps the end of a name longer than two lines", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resize: ResizeObserverCallback;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onMenu = vi.fn();
  const onClose = vi.fn();
  const render = (name: string) => act(async () => root.render(
    <TabItem name={name} tabCount={2} active onClick={() => {}} onMenu={onMenu} onClose={onClose} />,
  ));
  try {
    await render("北斗学院 数学");
    const actions = host.querySelector(".cmux-pill")!.parentElement!;
    expect(actions.parentElement!.style.flexWrap).toBe("wrap");
    expect(actions.querySelectorAll("button")).toHaveLength(2);
    expect(host.querySelector('[title="北斗学院 数学"]')!.textContent).toBe("北斗学院 数学");

    const long = "北斗学院 新年度の教材と授業で使う問題集の準備 資料";
    await render(long);
    const label = host.querySelector<HTMLElement>(".cmux-workspace-name")!;
    const full = label.querySelector<HTMLElement>(".cmux-workspace-name-full")!;
    full.style.lineHeight = "20px";
    const lines = (height: number) => act(() => resize!([
      { target: full, contentRect: { height } } as ResizeObserverEntry,
    ], {} as ResizeObserver));
    lines(60);
    expect(label.title).toBe(long);
    const tail = label.querySelector<HTMLElement>(".cmux-workspace-name-tail")!;
    expect(tail.dir).toBe("rtl");
    expect(tail.getAttribute("aria-hidden")).toBe("true");
    expect(tail.textContent).toMatch(/資料$/);
    lines(40);
    expect(label.textContent).toBe(long);
    expect(label.querySelector(".cmux-workspace-name-tail")).toBeNull();
    await act(async () => actions.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
    await act(async () => actions.querySelector<HTMLButtonElement>('[title="ワークスペースを閉じる"]')!.click());
    expect(onMenu).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("does not save the shown name when the rename is confirmed unchanged", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onRename = vi.fn();
  await act(async () => root.render(<TabItem name="名前未定" tabCount={1} active onClick={() => {}} onClose={() => {}}
    onMenu={() => {}} onRename={onRename} />));
  const open = () => act(async () => {
    host.querySelector(".tab-workspace-item")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  const enter = (input: HTMLInputElement) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await open();
  await enter(host.querySelector("input")!);
  expect(onRename).not.toHaveBeenCalled();
  await open();
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ひかりスタ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await enter(input);
  expect(onRename.mock.calls).toEqual([["ひかりスタ"]]);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
