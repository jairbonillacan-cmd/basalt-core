import { cn } from "../utils/cn";
import { SlotText } from "./SlotText";

export interface CountdownProps {
  /** Segundos restantes totales */
  remainingSeconds: number;
  /** Muestra días cuando es cuenta regresiva de drop/show; false para holds 10:00 */
  showDays?: boolean;
  label?: string;
  tone?: "accent" | "primary" | "warning" | "danger";
  className?: string;
}

const TILE_TONE = {
  accent: "border-[var(--ev-accent-bd)] bg-[var(--ev-accent-bg)] text-[var(--ev-on-bg)]",
  primary: "border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] text-[var(--ev-on-bg)]",
  warning: "border-[var(--ev-warning-bd)] bg-[var(--ev-warning-bg)] text-[var(--ev-warning)]",
  danger: "border-[var(--ev-danger-bd)] bg-[var(--ev-danger-bg)] text-[var(--ev-danger)]",
} as const;

/**
 * Contador Split-Flap táctil (replica los tiles de cuenta regresiva de storyShare + Waiting Room + Holds 10:00).
 */
export function Countdown({
  remainingSeconds,
  showDays = true,
  label = "Cuenta regresiva",
  tone = "accent",
  className,
}: CountdownProps) {
  const safe = Math.max(0, Math.floor(remainingSeconds));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  const units = showDays
    ? [
        { key: "d", val: String(days).padStart(2, "0"), unit: "Días" },
        { key: "h", val: String(hours).padStart(2, "0"), unit: "Hrs" },
        { key: "m", val: String(minutes).padStart(2, "0"), unit: "Min" },
        { key: "s", val: String(seconds).padStart(2, "0"), unit: "Seg" },
      ]
    : [
        { key: "m", val: String(Math.floor(safe / 60)).padStart(2, "0"), unit: "Min" },
        { key: "s", val: String(seconds).padStart(2, "0"), unit: "Seg" },
      ];

  const readable = units.map((u) => `${Number(u.val)} ${u.unit}`).join(", ");

  return (
    <div
      role="timer"
      aria-label={`${label}: ${readable}`}
      className={cn("inline-flex flex-wrap items-center gap-2", className)}
    >
      {units.map((u) => (
        <div
          key={u.key}
          className={cn(
            "relative flex min-w-13 flex-col items-center overflow-hidden rounded-[var(--ev-radius-sm)] border px-2.5 py-2 shadow-[var(--ev-shadow-xs)]",
            TILE_TONE[tone],
          )}
        >
          {/* Línea divisoria split-flap sutil */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-[44%] h-px bg-[var(--ev-outline-variant)]"
          />
          <span className="text-xl leading-none font-bold">
            <SlotText text={u.val} tabular durationMs={160} staggerMs={12} />
          </span>
          <span className="mt-1 text-[0.625rem] font-semibold tracking-wider text-[var(--ev-muted)] uppercase">
            {u.unit}
          </span>
        </div>
      ))}
    </div>
  );
}
