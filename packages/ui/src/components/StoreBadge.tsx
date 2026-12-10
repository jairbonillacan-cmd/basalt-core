import { type ReactNode } from "react";
import { QrCode, Smartphone } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface StoreBadgeProps {
  platform: "ios" | "android";
  href?: string | undefined;
  onClick?: (() => void) | undefined;
  className?: string;
}

/**
 * Botón táctil de descarga App Store / Google Play (paridad /apps de shows.link en estilo Stepbro).
 */
export function StoreBadge({ platform, href, onClick, className }: StoreBadgeProps) {
  const isIos = platform === "ios";
  const cls = cn(
    "ev-btn inline-flex items-center gap-2.5 rounded-[var(--ev-radius-md)] bg-[var(--ev-primary)] px-4 py-2 text-left text-[var(--ev-on-primary)] no-underline shadow-[var(--ev-shadow-xs)]",
    className,
  );

  const body = (
    <>
      {isIos ? (
        <svg className="size-5 shrink-0 fill-current" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M16.4 12.8c0-2.1 1.7-3.1 1.8-3.2-1-1.5-2.5-1.7-3.1-1.7-1.3-.1-2.6.8-3.2.8-.7 0-1.7-.8-2.8-.8-1.5 0-2.8.9-3.5 2.2-1.5 2.6-.4 6.5 1.1 8.6.7 1 1.6 2.2 2.7 2.2 1.1 0 1.5-.7 2.8-.7 1.3 0 1.7.7 2.8.7 1.2 0 1.9-1 2.6-2.1.8-1.2 1.2-2.4 1.2-2.4-.1 0-2.4-.9-2.4-3.6ZM14.2 6.4c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 2-.5 2.5-1.2Z" />
        </svg>
      ) : (
        <Smartphone className="size-5 shrink-0" aria-hidden="true" />
      )}
      <span className="flex flex-col leading-tight">
        <span className="text-[0.625rem] opacity-75">Descárgala en</span>
        <span translate="no" className="text-sm font-bold tracking-[-0.015em]">
          {isIos ? "App Store" : "Google Play"}
        </span>
      </span>
    </>
  );

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => {
          triggerHaptic(10);
          onClick?.();
        }}
        className={cls}
      >
        {body}
      </a>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        triggerHaptic(10);
        onClick?.();
      }}
      className={cls}
    >
      {body}
    </button>
  );
}

export interface QrActionCardProps {
  title: string;
  description: string;
  qrSlot?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/**
 * Tarjeta de transferencia Escritorio → Celular con QR (paridad /apps de shows.link).
 */
export function QrActionCard({
  title,
  description,
  qrSlot,
  actions,
  className,
}: QrActionCardProps) {
  return (
    <article
      className={cn(
        "flex flex-col items-center gap-4 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-5 text-center sm:flex-row sm:text-left",
        className,
      )}
    >
      <div className="flex size-24 shrink-0 items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-white p-2 text-black">
        {qrSlot ?? <QrCode className="size-16" aria-label={title} />}
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <h3 className="m-0 text-sm font-bold text-[var(--ev-on-bg)]">{title}</h3>
        <p className="m-0 text-xs leading-relaxed text-[var(--ev-muted)]">{description}</p>
        {actions ? <div className="flex flex-wrap justify-center gap-2 pt-1 sm:justify-start">{actions}</div> : null}
      </div>
    </article>
  );
}
