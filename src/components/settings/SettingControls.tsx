/**
 * The parts every settings screen is built from. Text comes in three sizes
 * (screen name, row name and control, short note), and colour only marks a
 * switch that is on.
 */
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import "./SettingsDialog.css";
import { moveButtonChoice } from "../theme/backgroundChoices";
import { settingsStrings } from "./settingsStrings";

const classes = (base: string, off?: boolean) => (off ? `${base} is-off` : base);

export function SettingScreenName({ children }: { children: ReactNode }) {
  return <h2 className="cmux-set-screen">{children}</h2>;
}

/** A framed group of rows. `off` dims it and takes it out of reach. */
export function SettingCard({ children, off }: { children: ReactNode; off?: boolean }) {
  return <div className={classes("cmux-set-card", off)} inert={off}>{children}</div>;
}

export function SettingHeading({ children }: { children: ReactNode }) {
  return <h3 className="cmux-set-heading">{children}</h3>;
}

export function SettingRow({ name, note, off, children }: {
  name: ReactNode; note?: ReactNode; off?: boolean; children?: ReactNode;
}) {
  return (
    <div className={classes("cmux-set-row", off)} inert={off}>
      <div className="cmux-set-text">
        <span className="cmux-set-name">{name}</span>
        {note ? <span className="cmux-set-note">{note}</span> : null}
      </div>
      <div className="cmux-set-controls">{children}</div>
    </div>
  );
}

export function SettingSwitch({ id, label, checked, disabled, onChange }: {
  id?: string; label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <button type="button" role="switch" id={id} className="cmux-set-switch" aria-label={label} aria-checked={checked}
      disabled={disabled} onClick={() => onChange(!checked)} />
  );
}

/** Buttons side by side, one of them pressed; `null` presses none. */
export function SettingSegmented<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T | null;
  options: ReadonlyArray<{ value: T; label: ReactNode; disabled?: boolean }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="cmux-set-seg" role="group" aria-label={label} onKeyDown={moveButtonChoice}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} disabled={option.disabled}
          onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SettingCheck({ label, ariaLabel, title, checked, disabled, onChange }: {
  label: ReactNode; ariaLabel?: string; title?: string;
  checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <label className="cmux-set-check">
      <input type="checkbox" aria-label={ariaLabel} title={title} checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/** Name, "−", slider with a tick at the initial value, "＋", number. */
export function SettingSlider({ label, value, min, max, step = 1, initial, format = String, onChange, onCommit, onCancel }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  initial: number;
  format?: (value: number) => string;
  /** Every new value, also while the handle is being dragged. */
  onChange: (value: number) => void;
  /** The settled value: on letting go, and with each "−", "＋" or arrow key. */
  onCommit?: (value: number) => void;
  /** Drop an unfinished preview if the pointer is cancelled or the slider goes away. */
  onCancel?: () => void;
}) {
  // toFixed: 1.2 + 0.05 must not become 1.2500000000000002.
  const within = (next: number) => Math.min(max, Math.max(min, Number(next.toFixed(4))));
  const place = (at: number) => (within(at) - min) / (max - min);
  const stepTo = (next: number) => {
    onChange(within(next));
    onCommit?.(within(next));
  };
  const range = useRef<HTMLInputElement>(null);
  const drag = useRef<{ cancel?: () => void } | null>(null);
  const cancelDrag = () => {
    const pending = drag.current;
    drag.current = null;
    pending?.cancel?.();
  };
  useEffect(() => cancelDrag, []);
  useEffect(() => {
    // React's onChange also fires while dragging; the native "change" does not.
    const input = range.current;
    if (!input || !onCommit) return;
    const settle = () => {
      if (!drag.current) return;
      drag.current = null;
      onCommit(within(Number(input.value)));
    };
    input.addEventListener("change", settle);
    return () => input.removeEventListener("change", settle);
  });
  return (
    <div className="cmux-set-slide">
      <span className="cmux-set-name">{label}</span>
      <button type="button" className="cmux-set-step" aria-label={settingsStrings.stepDown(label)}
        disabled={value <= min} onClick={() => stepTo(value - step)}>−</button>
      <input ref={range} type="range" aria-label={label} aria-valuetext={format(value)} min={min} max={max} step={step}
        value={value} style={{ "--filled": place(value), "--initial": place(initial) } as CSSProperties}
        onPointerCancel={cancelDrag}
        onChange={(event) => {
          // A late native change after cancellation must not start another drag.
          if (onCommit) {
            if (event.nativeEvent.type !== "input") return;
            drag.current = { cancel: onCancel };
          }
          onChange(within(Number(event.target.value)));
        }} />
      <button type="button" className="cmux-set-step" aria-label={settingsStrings.stepUp(label)}
        disabled={value >= max} onClick={() => stepTo(value + step)}>＋</button>
      <output className="cmux-set-value">{format(value)}</output>
    </div>
  );
}

/** The "▼" button that opens the rest of a row; put a `SettingDetail` under it. */
export function SettingOpener({ label, open, controls, onToggle, children, fold }: {
  label?: string; open: boolean; controls?: string; onToggle: () => void; children: ReactNode; fold?: boolean;
}) {
  return (
    <button type="button" className={fold ? "cmux-set-fold" : "cmux-set-opener"} aria-label={label}
      aria-expanded={open} aria-controls={open ? controls : undefined}
      onClick={onToggle}>
      {children}
      <span aria-hidden="true">{open ? "▲" : "▼"}</span>
    </button>
  );
}

export function SettingDetail({ id, children }: { id?: string; children: ReactNode }) {
  return <div id={id} className="cmux-set-detail">{children}</div>;
}
