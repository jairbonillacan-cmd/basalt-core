import { type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { cn } from "../utils/cn";

export type BannerTone = "info" | "success" | "warning" | "danger";

export interface BannerProps {
  title: string;
  description?: ReactNode;
  tone?: BannerTone;
  action?: ReactNode;
  onDismiss?: (() => void) | undefined;
  /** Cuando es false, evita duplicar anuncios en lectores de pantalla para callouts estáticos */
  live?: boolean;
  className?: string;
}

const TONE_STYLES: Record<BannerTone, string> = {
  info: "border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] text-[var(--ev-on-bg)]",
  success: "border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] text-[var(--ev-on-bg)]",
  warning: "border-[var(--ev-warning-bd)] bg-[var(--ev-warning-bg)] text-[var(--ev-on-bg)]",
  danger: "border-[var(--ev-danger-bd)] bg-[var(--ev-danger-bg)] text-[var(--ev-on-bg)]",
};

const TONE_ICON: Record<BannerTone, ReactNode> = {
  info: <Info className="size-4 shrink-0 text-[var(--ev-accent)]" aria-hidden="true" />,
  success: <CheckCircle2 className="size-4 shrink-0 text-[var(--ev-success)]" aria-hidden="true" />,
  warning: <AlertTriangle className="size-4 shrink-0 text-[var(--ev-warning)]" aria-hidden="true" />,
  danger: <XCircle className="size-4 shrink-0 text-[var(--ev-danger)]" aria-hidden="true" />,
};

/**
 * Callout / Banner inline al estilo Stepbro Tasks (consejos SPEI en checkout, alertas KYC, Cashless offline).
 */
export function Banner({
  title,
  description,
  tone = "info",
  action,
  onDismiss,
  live = true,
  className,
}: BannerProps) {
  return (
    <div
      role={live ? (tone === "danger" || tone === "warning" ? "alert" : "status") : undefined}
      className={cn(
        "flex w-full min-w-0 items-start gap-3 rounded-[var(--ev-radius-md)] border px-4 py-3",
        TONE_STYLES[tone],
        className,
      )}
    >
      <span className="mt-0.5 shrink-0">{TONE_ICON[tone]}</span>

      <div className="min-w-0 flex-1 space-y-1">
        <p className="m-0 text-sm leading-snug font-semibold">{title}</p>
        {description ? (
          <div className="text-[0.8125rem] leading-relaxed text-[var(--ev-secondary)]">
            {description}
          </div>
        ) : null}
        {action ? <div className="pt-1.5">{action}</div> : null}
      </div>

      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Cerrar aviso"
          className="ev-btn size-11 shrink-0 rounded-full bg-transparent p-0 text-[var(--ev-muted)] sm:size-8"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
