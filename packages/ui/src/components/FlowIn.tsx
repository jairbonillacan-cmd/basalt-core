import { type CSSProperties, type ReactNode } from "react";
import { cn } from "../utils/cn";

export interface FlowInProps {
  children: ReactNode;
  delayMs?: number;
  variant?: "slide" | "scale";
  className?: string;
}

export function FlowIn({
  children,
  delayMs = 0,
  variant = "slide",
  className,
}: FlowInProps) {
  const style = { "--ev-flow-delay": `${delayMs}ms` } as CSSProperties;
  return (
    <div
      className={cn("ev-flow-in min-w-0", className)}
      data-flow-variant={variant}
      style={style}
    >
      {children}
    </div>
  );
}

export interface AmbientBackgroundProps {
  /** Subtle ambient intensity clamped strictly <= 0.24 per DESIGN-SYSTEM.md */
  intensity?: number;
  /** Optional custom tint color (e.g., extracted dominant flyer color) */
  accentColor?: string | undefined;
  className?: string;
}

/**
 * Fondo ambiental tipo Stepbro `PrettyBackground` con gradientes orbitales ligeros
 * calibrados <= 24% de opacidad (GPU-composited, pausado en prefers-reduced-motion).
 */
export function AmbientBackground({
  intensity = 0.2,
  accentColor,
  className,
}: AmbientBackgroundProps) {
  const safeIntensity = Math.min(Math.max(intensity, 0.06), 0.24);
  const style = accentColor
    ? ({ "--ev-accent": accentColor } as CSSProperties)
    : undefined;

  return (
    <div
      aria-hidden="true"
      className={cn("pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]", className)}
      style={style}
    >
      <div
        className="ev-ambient-blob-a absolute -top-1/3 -left-1/4 size-[75%] rounded-full blur-3xl"
        style={{
          opacity: safeIntensity,
          background:
            "radial-gradient(circle, var(--ev-accent) 0%, color-mix(in oklab, var(--ev-accent) 20%, transparent) 55%, transparent 75%)",
        }}
      />
      <div
        className="ev-ambient-blob-b absolute -right-1/4 -bottom-1/3 size-[70%] rounded-full blur-3xl"
        style={{
          opacity: safeIntensity * 0.75,
          background:
            "radial-gradient(circle, color-mix(in oklab, var(--ev-accent) 70%, var(--ev-primary)) 0%, transparent 72%)",
        }}
      />
    </div>
  );
}
