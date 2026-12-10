import { type ReactNode } from "react";
import { Plus, Wallet } from "lucide-react";
import { cn } from "../utils/cn";
import { Button } from "./Button";
import { Chip } from "./Chip";
import { SlotText } from "./SlotText";

export interface CashlessBalanceProps {
  balanceLabel: string;
  caption?: string;
  statusLabel?: string | undefined;
  onTopUp?: (() => void) | undefined;
  topUpLabel?: string;
  className?: string;
}

/**
 * Cápsula de saldo Cashless embebido en el QR del boleto (replica /cashless de shows.link al estilo Stepbro).
 */
export function CashlessBalance({
  balanceLabel,
  caption = "Saldo en tu ticket QR",
  statusLabel = "Acceso: Válido",
  onTopUp,
  topUpLabel = "Recargar",
  className,
}: CashlessBalanceProps) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-accent-bd)] bg-[var(--ev-surface-lowest)] p-4 shadow-[var(--ev-shadow-xs)]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-[var(--ev-accent-bg)] text-[var(--ev-accent)]"
        >
          <Wallet className="size-5" />
        </span>
        <div className="min-w-0">
          <p className="m-0 truncate text-xs text-[var(--ev-muted)]">{caption}</p>
          <p className="m-0 text-lg font-bold tracking-[-0.02em] text-[var(--ev-on-bg)]">
            <SlotText text={balanceLabel} tabular durationMs={180} staggerMs={12} />
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {statusLabel ? (
          <Chip tone="live" liveDot>
            {statusLabel}
          </Chip>
        ) : null}
        {onTopUp ? (
          <Button
            size="sm"
            variant="primary"
            shape="pill"
            leftIcon={<Plus className="size-3.5" aria-hidden="true" />}
            onClick={onTopUp}
            haptic
          >
            {topUpLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface ActivityItemProps {
  icon: ReactNode;
  title: string;
  description: string;
  timestamp: string;
  amount?: string | undefined;
  tone?: "neutral" | "success" | "danger";
  className?: string;
}

/**
 * Fila de actividad en tiempo real (notificación de cobro directo en /promoters,
 * escaneo en puerta o cobro Cashless en barra).
 */
export function ActivityItem({
  icon,
  title,
  description,
  timestamp,
  amount,
  tone = "neutral",
  className,
}: ActivityItemProps) {
  return (
    <article
      className={cn(
        "flex min-w-0 items-center gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3.5 py-3 shadow-[var(--ev-shadow-xs)]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-10 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)]",
          tone === "success"
            ? "bg-[var(--ev-success-bg)] text-[var(--ev-success)]"
            : tone === "danger"
              ? "bg-[var(--ev-danger-bg)] text-[var(--ev-danger)]"
              : "bg-[var(--ev-accent-bg)] text-[var(--ev-accent)]",
        )}
      >
        {icon}
      </span>

      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-baseline justify-between gap-2">
          <p className="m-0 truncate text-sm font-semibold text-[var(--ev-on-bg)]">{title}</p>
          <span className="shrink-0 text-xs text-[var(--ev-muted)]">{timestamp}</span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <p className="m-0 truncate text-xs text-[var(--ev-secondary)]">{description}</p>
          {amount ? (
            <span
              className={cn(
                "ev-tabular shrink-0 text-xs font-bold",
                tone === "success"
                  ? "text-[var(--ev-success)]"
                  : tone === "danger"
                    ? "text-[var(--ev-danger)]"
                    : "text-[var(--ev-on-bg)]",
              )}
            >
              {amount}
            </span>
          ) : null}
        </div>
      </div>
    </article>
  );
}
