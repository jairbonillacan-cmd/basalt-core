import { type ReactNode } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";

export interface EventMetaRowProps {
  /** Icono o DateBadge a la izquierda */
  leading: ReactNode;
  title: string;
  subtitle?: string | undefined;
  trailing?: "chevron" | "external" | "none" | ReactNode;
  /** Variante contenedor tipo botón (como "Compartir show") o plana (fecha/venue) */
  surface?: "plain" | "card";
  href?: string | undefined;
  external?: boolean;
  onClick?: (() => void) | undefined;
  className?: string;
}

/**
 * Fila de metadatos de evento (Fecha + DateBadge, Venue + Google Maps ↗, Compartir show ›).
 * Optimizada para targets >= 44px en móvil y hover fino en escritorio.
 */
export function EventMetaRow({
  leading,
  title,
  subtitle,
  trailing = "chevron",
  surface = "plain",
  href,
  external = false,
  onClick,
  className,
}: EventMetaRowProps) {
  const trailingEl =
    trailing === "none" ? null : trailing === "external" ? (
      <ArrowUpRight className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
    ) : trailing === "chevron" ? (
      <ChevronRight className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
    ) : (
      trailing
    );

  const sharedClass = cn(
    "flex min-h-[max(2.75rem,var(--ev-target-min))] w-full min-w-0 items-center gap-3 text-left transition-colors duration-150",
    surface === "card"
      ? "rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3.5 py-2.5 hover:bg-[var(--ev-surface-low)]"
      : "rounded-[var(--ev-radius-md)] px-1.5 py-1 hover:bg-[var(--ev-subtle-bg)]",
    className,
  );

  const inner = (
    <>
      <span className="shrink-0">{leading}</span>
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block text-sm leading-snug font-semibold text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
          {title}
        </span>
        {subtitle ? (
          <span className="line-clamp-2 text-xs leading-relaxed text-[var(--ev-muted)]">{subtitle}</span>
        ) : null}
      </span>
      {trailingEl}
    </>
  );

  if (href) {
    return (
      <a
        href={href}
        target={external ? "_blank" : undefined}
        rel={external ? "noopener noreferrer" : undefined}
        onClick={onClick}
        className={cn(sharedClass, "no-underline")}
      >
        {inner}
      </a>
    );
  }

  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={cn(sharedClass, "cursor-pointer border-0 bg-transparent")}>
        {inner}
      </button>
    );
  }

  return <div className={sharedClass}>{inner}</div>;
}
