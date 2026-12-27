// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SettingCard, SettingCheck, SettingDetail, SettingOpener, SettingRow, SettingSegmented, SettingSlider,
  SettingSwitch,
} from "../../src/components/settings/SettingControls";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(() => root.render(node));
const click = (element: Element) => act(() => (element as HTMLElement).click());
const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;

describe("settings parts", () => {
  it("turns a switch over and keeps a disabled one", () => {
    const onChange = vi.fn();
    render(<SettingSwitch label="AI 連携" checked onChange={onChange} />);
    const button = find('[role="switch"]');
    expect(button.getAttribute("aria-checked")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("AI 連携");
    expect(button.tagName).toBe("BUTTON");
    click(button);
    expect(onChange).toHaveBeenCalledWith(false);
    render(<SettingSwitch label="AI 連携" checked={false} disabled onChange={onChange} />);
    click(find('[role="switch"]'));
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("presses the chosen button and not one that cannot be chosen", () => {
    const onChange = vi.fn();
    render(<SettingSegmented label="エフォート" value="low" onChange={onChange}
      options={[{ value: "low", label: "low" }, { value: "max", label: "max", disabled: true }, { value: "high", label: "high" }]} />);
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    buttons.forEach(click);
    expect(onChange.mock.calls).toEqual([["low"], ["high"]]);
  });

  it("moves through enabled choices with arrows, Home and End", () => {
    const onChange = vi.fn();
    render(<SettingSegmented label="選択" value="a" onChange={onChange}
      options={[{ value: "a", label: "A" }, { value: "b", label: "B", disabled: true }, { value: "c", label: "C" }]} />);
    const buttons = host.querySelectorAll("button");
    buttons[0].focus();
    for (const [key, index] of [["ArrowRight", 2], ["ArrowDown", 0], ["ArrowLeft", 2], ["Home", 0], ["End", 2]] as const) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(buttons[index]);
      expect(onChange).toHaveBeenLastCalledWith(index === 0 ? "a" : "c");
    }
  });

  it("checks a box from its label", () => {
    const onChange = vi.fn();
    render(<SettingCheck label="通知の音" checked={false} onChange={onChange} />);
    click(find("label"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("moves a slider one step at a time inside its ends and marks the initial value", () => {
    function Harness() {
      const [value, setValue] = useState(1.2);
      return <SettingSlider label="行間" value={value} min={1} max={1.3} step={0.05} initial={1.15}
        format={(at) => at.toFixed(2)} onChange={setValue} />;
    }
    render(<Harness />);
    const down = find('[aria-label="行間を小さく"]') as HTMLButtonElement;
    const up = find('[aria-label="行間を大きく"]') as HTMLButtonElement;
    const range = find('input[type="range"]') as HTMLInputElement;
    // The arrow keys move a native range by `step`.
    expect(range.step).toBe("0.05");
    expect(Number(range.style.getPropertyValue("--initial"))).toBeCloseTo(0.5);
    click(up);
    expect(find("output").textContent).toBe("1.25");
    click(up);
    click(up);
    expect(find("output").textContent).toBe("1.30");
    expect(up.disabled).toBe(true);
    for (let i = 0; i < 9; i++) click(down);
    expect(find("output").textContent).toBe("1.00");
    expect(down.disabled).toBe(true);
  });

  it("tells a drag apart from letting go, and counts a step as both", () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    function Harness() {
      const [value, setValue] = useState(100);
      return <SettingSlider label="大きさ" value={value} min={70} max={150} step={5} initial={100}
        onChange={(next) => { onChange(next); setValue(next); }} onCommit={onCommit} />;
    }
    render(<Harness />);
    const range = find('input[type="range"]') as HTMLInputElement;
    const drag = (to: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(range, to);
      range.dispatchEvent(new Event("input", { bubbles: true }));
    });
    drag("110");
    drag("120");
    expect(onChange.mock.calls).toEqual([[110], [120]]);
    expect(onCommit).not.toHaveBeenCalled();
    // A browser sends "change" on letting go, and after each arrow key.
    act(() => { range.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onCommit.mock.calls).toEqual([[120]]);
    click(find('[aria-label="大きさを大きく"]'));
    expect(onChange).toHaveBeenLastCalledWith(125);
    expect(onCommit.mock.calls).toEqual([[120], [125]]);
  });

  it("cancels only an unsettled slider when it disappears or loses the pointer", () => {
    const cancel = vi.fn();
    const change = vi.fn();
    const commit = vi.fn();
    const mount = () => render(<SettingSlider label="濃さ" min={0} max={100} value={50} initial={50}
      onChange={change} onCommit={commit} onCancel={cancel} />);
    const fire = (type: string, value?: string) => act(() => {
      const range = find("input");
      if (value) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(range, value);
      range.dispatchEvent(new Event(type, { bubbles: true }));
    });
    mount();
    fire("input", "30");
    render(null);
    expect(cancel).toHaveBeenCalledOnce();
    mount();
    fire("input", "40");
    fire("pointercancel");
    fire("change", "40");
    expect(change.mock.calls).toEqual([[30], [40]]);
    expect(commit).not.toHaveBeenCalled();
    fire("input", "60");
    fire("change", "60");
    expect(commit).toHaveBeenCalledExactlyOnceWith(60);
    render(null);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("opens the rest of a row with the ▼ button", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <SettingOpener open={open} controls="more" onToggle={() => setOpen(!open)}>上と同じ</SettingOpener>
        {open ? <SettingDetail id="more">送る物</SettingDetail> : null}
      </>;
    }
    render(<Harness />);
    const button = find("button");
    expect([button.getAttribute("aria-expanded"), button.textContent]).toEqual(["false", "上と同じ▼"]);
    click(button);
    expect([button.getAttribute("aria-expanded"), button.textContent]).toEqual(["true", "上と同じ▲"]);
    expect(find("#more").textContent).toBe("送る物");
  });

  it("dims a switched-off frame and takes it out of reach", () => {
    render(<SettingCard off><SettingRow name="返信案" note="1 行"><button>x</button></SettingRow></SettingCard>);
    const card = find(".cmux-set-card");
    expect(card.classList.contains("is-off")).toBe(true);
    expect(card.hasAttribute("inert")).toBe(true);
    render(<SettingCard><SettingRow name="返信案" /></SettingCard>);
    expect(find(".cmux-set-card").hasAttribute("inert")).toBe(false);
  });

  it("uses three text sizes, theme colours, and the accent only for on and focus", () => {
    const dialog = readFileSync("src/components/settings/SettingsDialog.tsx", "utf8");
    expect(new Set(dialog.match(/fontSize: "[^"]+"/g))).toEqual(new Set([
      'fontSize: "var(--cmux-text-16)"', 'fontSize: "var(--cmux-text-13)"', 'fontSize: "var(--cmux-text-12)"',
    ]));
    const css = readFileSync("src/components/settings/SettingsDialog.css", "utf8");
    const parts = css.slice(css.indexOf("/* Settings parts"));
    expect(new Set(parts.match(/font-size: [^;]+/g))).toEqual(new Set([
      "font-size: var(--cmux-text-16)", "font-size: var(--cmux-text-13)", "font-size: var(--cmux-text-12)",
    ]));
    expect(parts).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    for (const rule of parts.split("}").filter((rule) => rule.includes("var(--cmux-accent)"))) {
      expect(rule).toMatch(/\[aria-checked="true"\]|:focus-visible/);
    }
  });
});
