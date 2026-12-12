import { type ReactNode } from "react";
import { ChevronDown, Plus } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import { Chip, type ChipTone } from "./Chip";
import { Divider } from "./Divider";
import { Stepper } from "./Stepper";

export interface TicketTierRowProps {
  name: string;
  subtitle?: string | undefined;
  /** Descripción larga desplegable en <details> nativo */
  description?: string | undefined;
  priceLabel: string;
  feeHint?: string | undefined;
  thumbnailSrc?: string | undefined;
  badge?: { label: string; tone?: ChipTone; icon?: ReactNode } | undefined;
  /** "quantity" alterna "+ Agregar" <-> Stepper; "picker" abre selector de asientos/mesas */
  mode?: "quantity" | "picker";
  quantity?: number;
  maxQuantity?: number;
  onQuantityChange?: ((next: number) => void) | undefined;
  pickerLabel?: string;
  pickerSummary?: string | undefined;
  onOpenPicker?: (() => void) | undefined;
  soldOut?: boolean;
  onWaitlist?: (() => void) | undefined;
  className?: string;
}

/**
 * Fila interactiva de fase/boleto (replica las tarjetas VIP / Early Access / General de shows.link
 * en desktop y móvil con morfología Stepbro y cero layout shift al seleccionar).
 */
export function TicketTierRow({
  name,
  subtitle,
  description,
  priceLabel,
  feeHint = "+ cargos",
  thumbnailSrc,
  badge,
  mode = "quantity",
  quantity = 0,
  maxQuantity = 8,
  onQuantityChange,
  pickerLabel = "Elegir",
  pickerSummary,
  onOpenPicker,
  soldOut = false,
  onWaitlist,
  className,
}: TicketTierRowProps) {
  const isSelected = quantity > 0;

  return (
    <article
      data-selected={isSelected ? "true" : undefined}
      className={cn(
        "min-w-0 rounded-[var(--ev-radius-lg)] border bg-[var(--ev-surface-lowest)] p-4 transition-[border-color,background-color,box-shadow] duration-150",
        isSelected
          ? "border-[var(--ev-on-bg)] bg-[var(--ev-surface-low)] shadow-[0_0_0_1px_var(--ev-on-bg)]"
          : "border-[var(--ev-outline-variant)]",
        soldOut && "opacity-70",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {thumbnailSrc ? (
            <span className="inline-flex h-11 w-14 shrink-0 items-center justify-center overflow-hidden rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)]">
              <img
                src={thumbnailSrc}
                alt=""
                width={56}
                height={44}
                loading="lazy"
                className="size-full object-cover"
              />
            </span>
          ) : null}

          <div className="min-w-0 flex-1 space-y-1">
            {description ? (
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[0.9375rem] leading-snug font-semibold tracking-[-0.015em] text-[var(--ev-on-bg)] [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 [overflow-wrap:break-word]">{name}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 text-[var(--ev-muted)] transition-transform duration-150 group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <p className="mt-1.5 mb-0 text-xs leading-relaxed text-[var(--ev-secondary)]">
                  {description}
                </p>
              </details>
            ) : (
              <h3 className="m-0 text-[0.9375rem] leading-snug font-semibold tracking-[-0.015em] text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                {name}
              </h3>
            )}

            {subtitle ? (
              <p className="m-0 text-xs leading-snug text-[var(--ev-muted)]">{subtitle}</p>
            ) : null}
          </div>
        </div>

        {badge ? (
          <Chip tone={badge.tone ?? "warning"} icon={badge.icon}>
            {badge.label}
          </Chip>
        ) : soldOut ? (
          <Chip tone="neutral">Agotado</Chip>
        ) : null}
      </div>

      <Divider variant="perforated" className="my-3" />

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <span className="ev-tabular block text-base leading-tight font-semibold text-[var(--ev-on-bg)]">
            {priceLabel}
          </span>
          {feeHint ? (
            <span className="mt-0.5 block text-[0.75rem] leading-tight text-[var(--ev-muted)]">
              {feeHint}
            </span>
          ) : null}
          {pickerSummary ? (
            <p className="ev-tabular mt-0.5 mb-0 truncate text-xs font-medium text-[var(--ev-secondary)]">
              {pickerSummary}
            </p>
          ) : null}
        </div>

        <div className="shrink-0">
          {soldOut ? (
            onWaitlist ? (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic(12);
                  onWaitlist();
                }}
                className="ev-btn inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-2 text-[0.8125rem] font-semibold text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:min-h-9"
              >
                Lista de espera
              </button>
            ) : (
              <button
                type="button"
                disabled
                className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-2 text-[0.8125rem] font-semibold text-[var(--ev-on-bg)] sm:min-h-9"
              >
                Agotado
              </button>
            )
          ) : mode === "picker" ? (
            <button
              type="button"
              onClick={() => {
                triggerHaptic(12);
                onOpenPicker?.();
              }}
              className={cn(
                "ev-btn inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full border px-3.5 py-2 text-[0.8125rem] font-semibold text-[var(--ev-on-bg)] sm:min-h-9",
                isSelected
                  ? "border-[var(--ev-on-bg)] bg-[var(--ev-surface-high)]"
                  : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] hover:bg-[var(--ev-surface-high)]",
              )}
            >
              {isSelected ? `Editar (${quantity})` : pickerLabel}
            </button>
          ) : quantity > 0 ? (
            <Stepper
              label={name}
              value={quantity}
              min={0}
              max={maxQuantity}
              onChange={(next) => onQuantityChange?.(next)}
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                triggerHaptic(12);
                onQuantityChange?.(1);
              }}
              className="ev-btn inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-2 text-[0.8125rem] font-semibold text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:min-h-9"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Agregar</span>
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
