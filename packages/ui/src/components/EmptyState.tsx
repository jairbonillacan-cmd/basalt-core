import { type ReactNode } from "react";
import { cn } from "../utils/cn";
import { BRAND_MARK_PATH_D } from "./BrandMark";

export type EmptyStateIllustration = "no-tickets" | "no-results" | "404" | "offline-retry";

export interface EmptyStateProps {
  title: string;
  description?: string | undefined;
  /** Ilustración vectorial oficial de docs/brand/kit-producto/svg (<1.2 KB c/u, adaptable light/dark) */
  illustration?: EmptyStateIllustration | undefined;
  icon?: ReactNode;
  action?: ReactNode;
  variant?: "dashed" | "surface";
  className?: string | undefined;
}

function OfficialIllustration({ kind }: { kind: EmptyStateIllustration }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 240 160"
      width="240"
      height="160"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className="h-28 w-auto max-w-full shrink-0"
    >
      <rect width="240" height="160" rx="18" fill="var(--ev-surface-lowest)" stroke="var(--ev-outline-variant)" />

      {kind === "no-tickets" ? (
        <>
          <rect x="64" y="34" width="112" height="72" rx="14" stroke="var(--ev-on-bg)" strokeWidth="2.5" strokeDasharray="6 5" />
          <g transform="translate(95 54) scale(0.5)">
            <path d={BRAND_MARK_PATH_D} fill="var(--ev-muted)" />
          </g>
          <rect x="158" y="90" width="12" height="12" rx="2.6" fill="var(--ev-brand-signal)" />
          <text x="120" y="140" textAnchor="middle" fontFamily="var(--ev-font-mono)" fontSize="11" fontWeight="600" fill="var(--ev-muted)">
            AÚN NO TIENES BOLETOS
          </text>
        </>
      ) : null}

      {kind === "no-results" ? (
        <>
          <circle cx="120" cy="68" r="42" stroke="var(--ev-outline-strong)" strokeWidth="2" strokeDasharray="5 5" />
          <circle cx="120" cy="68" r="26" stroke="var(--ev-muted)" strokeWidth="2" />
          <rect x="113" y="61" width="14" height="14" rx="3.1" fill="var(--ev-brand-signal)" />
          <line x1="148" y1="96" x2="166" y2="114" stroke="var(--ev-on-bg)" strokeWidth="3" strokeLinecap="round" />
          <text x="120" y="140" textAnchor="middle" fontFamily="var(--ev-font-mono)" fontSize="11" fontWeight="600" fill="var(--ev-muted)">
            SIN SHOWS CON ESE FILTRO
          </text>
        </>
      ) : null}

      {kind === "404" ? (
        <>
          <g transform="translate(46 40) rotate(-7)">
            <path d="M12 0 H56 V72 H12 A12 12 0 0 1 0 60 V45 A9 9 0 0 0 0 27 V12 A12 12 0 0 1 12 0 Z" stroke="var(--ev-on-bg)" strokeWidth="2.5" />
            <line x1="20" y1="26" x2="42" y2="26" stroke="var(--ev-muted)" strokeWidth="2.5" strokeLinecap="round" />
            <line x1="20" y1="40" x2="36" y2="40" stroke="var(--ev-muted)" strokeWidth="2.5" strokeLinecap="round" />
          </g>
          <g transform="translate(132 48) rotate(11)">
            <path d="M0 0 H44 A12 12 0 0 1 56 12 V27 A9 9 0 0 0 56 45 V60 A12 12 0 0 1 44 72 H0 Z" stroke="var(--ev-on-bg)" strokeWidth="2.5" />
            <rect x="20" y="28" width="14" height="14" rx="3.1" fill="var(--ev-brand-signal)" />
          </g>
          <text x="120" y="140" textAnchor="middle" fontFamily="var(--ev-font-mono)" fontSize="11" fontWeight="600" fill="var(--ev-muted)">
            404 · TALÓN NO ENCONTRADO
          </text>
        </>
      ) : null}

      {kind === "offline-retry" ? (
        <>
          <path d="M84 80 A38 38 0 0 1 156 60" stroke="var(--ev-on-bg)" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M156 80 A38 38 0 0 1 84 100" stroke="var(--ev-muted)" strokeWidth="2.5" strokeLinecap="round" strokeDasharray="5 5" />
          <rect x="113" y="63" width="14" height="14" rx="3.1" fill="var(--ev-brand-signal)" />
          <text x="120" y="140" textAnchor="middle" fontFamily="var(--ev-font-mono)" fontSize="11" fontWeight="600" fill="var(--ev-muted)">
            RECONECTANDO AL EDGE MX
          </text>
        </>
      ) : null}
    </svg>
  );
}

/**
 * Estado vacío / error de eventos.now con soporte para los 4 SVGs oficiales (<1.2 KB)
 * de docs/brand/kit-producto/svg y estética táctil Stepbro.
 */
export function EmptyState({
  title,
  description,
  illustration,
  icon,
  action,
  variant = "dashed",
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col items-center justify-center gap-3 rounded-[var(--ev-radius-lg)] px-6 py-8 text-center",
        variant === "dashed"
          ? "border border-dashed border-[var(--ev-outline-strong)] bg-[var(--ev-surface-low)]"
          : "border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]",
        className,
      )}
    >
      {illustration ? (
        <OfficialIllustration kind={illustration} />
      ) : icon ? (
        <span
          aria-hidden="true"
          className="inline-flex size-12 shrink-0 items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]"
        >
          {icon}
        </span>
      ) : null}

      <div className="max-w-md space-y-1">
        <h3 className="m-0 text-base font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]">
          {title}
        </h3>
        {description ? (
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-muted)]">{description}</p>
        ) : null}
      </div>

      {action ? <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
