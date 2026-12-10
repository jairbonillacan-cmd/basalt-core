import { type CSSProperties, type ReactNode } from "react";
import { cn } from "../utils/cn";

export type SkeletonVariant = "line" | "rect" | "circle" | "pill";

export interface SkeletonProps {
  variant?: SkeletonVariant;
  width?: string;
  height?: string;
  className?: string;
}

const VARIANT_CLASSES: Record<SkeletonVariant, string> = {
  line: "h-4 w-full rounded-[var(--ev-radius-xs)]",
  rect: "h-28 w-full rounded-[var(--ev-radius-lg)]",
  circle: "size-11 rounded-full shrink-0",
  pill: "h-7 w-24 rounded-full",
};

/**
 * Placeholder shimmer con dimensiones explícitas (CLS = 0.00) y pausa automática en reduced-motion.
 */
export function Skeleton({
  variant = "line",
  width,
  height,
  className,
}: SkeletonProps) {
  const style: CSSProperties | undefined =
    width || height ? { ...(width ? { width } : {}), ...(height ? { height } : {}) } : undefined;

  return (
    <span
      aria-hidden="true"
      className={cn("ev-shimmer block", VARIANT_CLASSES[variant], className)}
      style={style}
    />
  );
}

export interface SkeletonHostProps {
  loading: boolean;
  loadingLabel?: string;
  children: ReactNode;
  className?: string;
}

/**
 * Contenedor semántico `comp.skeleton-reveal` (devand-ui + MWG `aria-busy="true"`).
 * Marca hijos con `.ev-skel-target` para enmascarar el DOM real sin duplicar layouts ni provocar CLS.
 */
export function SkeletonHost({
  loading,
  loadingLabel = "Cargando contenido…",
  children,
  className,
}: SkeletonHostProps) {
  return (
    <div className={cn("relative min-w-0", className)}>
      <span className="ev-sr-only" role="status" aria-live="polite">
        {loading ? loadingLabel : ""}
      </span>
      <div
        aria-busy={loading}
        aria-hidden={loading || undefined}
        inert={loading}
        className="ev-skeleton-host"
      >
        {children}
      </div>
    </div>
  );
}
