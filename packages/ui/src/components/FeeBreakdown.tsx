import { cn } from "../utils/cn";
import { SlotText } from "./SlotText";
import { Tooltip } from "./Tooltip";

export interface FeeLineItem {
  id: string;
  label: string;
  amount: string;
  tooltip?: string | undefined;
  tone?: "default" | "discount" | "muted";
}

export interface FeeBreakdownProps {
  items: readonly FeeLineItem[];
  totalLabel?: string;
  totalAmount: string;
  footnote?: string | undefined;
  className?: string;
}

/**
 * Recibo transparente línea por línea en <dl> (paridad /fees y checkout #review-order-modal
 * con Toggletip explicativo de IVA 16% y odómetro SlotText en Total).
 */
export function FeeBreakdown({
  items,
  totalLabel = "Total a pagar",
  totalAmount,
  footnote,
  className,
}: FeeBreakdownProps) {
  return (
    <div
      className={cn(
        "rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4",
        className,
      )}
    >
      <dl className="m-0 space-y-2.5 text-sm">
        {items.map((item) => (
          <div key={item.id} className="flex items-center justify-between gap-3">
            <dt className="flex min-w-0 items-center gap-1.5 leading-snug text-[var(--ev-secondary)]">
              <span className="min-w-0 [overflow-wrap:break-word]">{item.label}</span>
              {item.tooltip ? (
                <Tooltip
                  variant="toggletip"
                  label={`Más información sobre ${item.label}`}
                  content={item.tooltip}
                />
              ) : null}
            </dt>
            <dd
              className={cn(
                "ev-tabular m-0 shrink-0 whitespace-nowrap font-medium",
                item.tone === "discount"
                  ? "text-[var(--ev-on-bg)]"
                  : item.tone === "muted"
                    ? "text-[var(--ev-muted)]"
                    : "text-[var(--ev-on-bg)]",
              )}
            >
              {item.amount}
            </dd>
          </div>
        ))}

        <div className="flex items-baseline justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-3 text-base font-bold text-[var(--ev-on-bg)]">
          <dt>{totalLabel}</dt>
          <dd className="m-0 shrink-0">
            <SlotText text={totalAmount} tabular durationMs={180} staggerMs={12} />
          </dd>
        </div>
      </dl>

      {footnote ? (
        <p className="mt-2.5 mb-0 text-xs text-[var(--ev-muted)]">{footnote}</p>
      ) : null}
    </div>
  );
}
