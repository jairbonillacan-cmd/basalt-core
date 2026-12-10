import { type ReactNode } from "react";
import { cn } from "../utils/cn";

export type ChipTone = "neutral" | "accent" | "live" | "success" | "warning" | "danger";

export interface ChipProps {
  tone?: ChipTone;
  icon?: ReactNode;
  liveDot?: boolean;
  mono?: boolean;
  children: ReactNode;
  className?: string;
}

const TONE_CLASSES: Record<ChipTone, string> = {
  neutral:
    "bg-[var(--ev-surface)] text-[var(--ev-on-bg)] border-[var(--ev-outline-variant)]",
  accent: "bg-[var(--ev-accent-bg)] text-[var(--ev-on-bg)] border-[var(--ev-accent-bd)]",
  live: "bg-[var(--ev-success-bg)] text-[var(--ev-success)] border-[var(--ev-success-bd)]",
  success: "bg-[var(--ev-success-bg)] text-[var(--ev-success)] border-[var(--ev-success-bd)]",
  warning: "bg-[var(--ev-warning-bg)] text-[var(--ev-warning)] border-[var(--ev-warning-bd)]",
  danger: "bg-[var(--ev-danger-bg)] text-[var(--ev-danger)] border-[var(--ev-danger-bd)]",
};

export function Chip({
  tone = "neutral",
  icon,
  liveDot = false,
  mono = false,
  children,
  className,
}: ChipProps) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs leading-none font-medium whitespace-nowrap",
        TONE_CLASSES[tone],
        mono && "ev-tabular",
        className,
      )}
    >
      {liveDot ? (
        <span className="relative flex size-2 shrink-0" aria-hidden="true">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-current opacity-60 motion-reduce:animate-none" />
          <span className="relative inline-flex size-2 rounded-full bg-current" />
        </span>
      ) : null}
      {icon ? <span className="inline-flex shrink-0 items-center">{icon}</span> : null}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
