import { useId } from "react";

interface BackgroundRangeProps {
  label: string;
  value: number;
  min: number;
  max: number;
  unit?: string;
  change: (v: number) => void;
  describe?: string;
  showBounds?: boolean;
}

export function BackgroundRange({ label, value, min, max, unit = "%", change, describe, showBounds }: BackgroundRangeProps) {
  const id = useId();
  const display = describe ?? `${value}${unit}`;
  return (
    <div className="bg-range">
      <label htmlFor={id}>{label}</label>
      <output htmlFor={id}>{display}</output>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        aria-label={label}
        aria-valuetext={display}
        disabled={min === max}
        onChange={event => change(event.currentTarget.valueAsNumber)}
      />
      {showBounds && min < max && (
        <span className="bg-bounds" aria-hidden="true">
          <span>{min}{unit}</span>
          <span>{max}{unit}</span>
        </span>
      )}
    </div>
  );
}
