import { useId, useRef, type CSSProperties, type InputHTMLAttributes } from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface SliderProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  /** Puntos de anclaje magnético opcionales (comp.magnetic-slider de devand-ui) */
  snapPoints?: readonly number[] | undefined;
  onChange: (value: number) => void;
  /** Texto formateado para lectura visual y aria-valuetext (ej. "$1,500 MXN") */
  formatValue?: (value: number) => string;
  className?: string;
}

/**
 * Range Slider nativo (<input type="range">) según Modern Web Guidance con soporte opcional
 * de puntos magnéticos (`snapPoints`) y respuesta háptica al encajar.
 */
export function Slider({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  snapPoints,
  onChange,
  formatValue,
  className,
  id,
  disabled,
  ...rest
}: SliderProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const lastSnapRef = useRef<number | null>(null);
  const range = Math.max(max - min, 1);
  const pct = Math.min(100, Math.max(0, ((value - min) / range) * 100));
  const displayValue = formatValue ? formatValue(value) : String(value);

  const handleChange = (raw: number) => {
    if (snapPoints && snapPoints.length > 0) {
      const tolerance = range * 0.032;
      const hit = snapPoints.find((sp) => Math.abs(sp - raw) <= tolerance);
      if (hit !== undefined) {
        if (lastSnapRef.current !== hit) {
          lastSnapRef.current = hit;
          triggerHaptic(8);
        }
        onChange(hit);
        return;
      }
      lastSnapRef.current = null;
    }
    onChange(raw);
  };

  return (
    <div className={cn("w-full min-w-0 space-y-1", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={inputId} className="text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
          {label}
        </label>
        <output htmlFor={inputId} className="ev-tabular text-sm font-semibold text-[var(--ev-on-bg)]">
          {displayValue}
        </output>
      </div>

      <div className="relative">
        <input
          id={inputId}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-valuetext={displayValue}
          onChange={(e) => handleChange(Number(e.target.value))}
          style={{ "--ev-slider-pct": `${pct.toFixed(2)}%` } as CSSProperties}
          className="ev-slider"
          {...rest}
        />

        {snapPoints && snapPoints.length > 0 ? (
          <div aria-hidden="true" className="pointer-events-none relative -mt-2 h-2">
            {snapPoints.map((sp) => {
              const spPct = Math.min(100, Math.max(0, ((sp - min) / range) * 100));
              const isHit = Math.abs(value - sp) < 0.001;
              return (
                <span
                  key={sp}
                  style={{ left: `${spPct.toFixed(2)}%` }}
                  className={cn(
                    "absolute top-0 size-1.5 -translate-x-1/2 rounded-full transition-colors",
                    isHit ? "bg-[var(--ev-brand-signal)]" : "bg-[var(--ev-outline-strong)]",
                  )}
                />
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
