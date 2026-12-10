import { type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../utils/cn";

export type SurfaceElevation = "lowest" | "low" | "base" | "high" | "glass";

export interface SurfaceProps extends HTMLAttributes<HTMLDivElement> {
  elevation?: SurfaceElevation;
  interactive?: boolean;
  stub?: boolean;
  /** Optional dynamic event flyer accent color override */
  accentColor?: string | undefined;
  children: ReactNode;
}

const ELEVATION_CLASSES: Record<SurfaceElevation, string> = {
  lowest: "bg-[var(--ev-surface-lowest)] border-[var(--ev-outline-variant)]",
  low: "bg-[var(--ev-surface-low)] border-[var(--ev-outline-variant)]",
  base: "bg-[var(--ev-surface)] border-[var(--ev-outline-variant)]",
  high: "bg-[var(--ev-surface-high)] border-[var(--ev-outline-strong)]",
  glass:
    "bg-[var(--ev-glass-bg)] border-[var(--ev-outline-variant)] backdrop-blur-2xl shadow-[var(--ev-shadow-md)]",
};

export function Surface({
  elevation = "low",
  interactive = false,
  stub = false,
  accentColor,
  className,
  style,
  children,
  ...rest
}: SurfaceProps) {
  const mergedStyle: CSSProperties | undefined = accentColor
    ? ({ ...style, "--ev-accent": accentColor } as CSSProperties)
    : style;

  return (
    <div
      className={cn(
        "rounded-[var(--ev-radius-lg)] border",
        ELEVATION_CLASSES[elevation],
        interactive && "ev-card-interactive",
        stub && "ev-ticket-notch",
        className,
      )}
      style={mergedStyle}
      {...rest}
    >
      {children}
    </div>
  );
}
