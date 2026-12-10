import { type ReactNode } from "react";
import { ChevronDown, Plus, Ticket } from "lucide-react";
import { cn } from "../utils/cn";
import { Button } from "./Button";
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
        "min-w-0 rounded-[var(--ev-radius-lg)] border bg-[var(--ev-surface-lowest)] p-4 transition-[border-color,box-shadow] duration-150",
        isSelected
          ? "border-[var(--ev-accent)] shadow-[0_0_0_1px_var(--ev-accent)]"
          : "border-[var(--ev-outline-variant)]",
        soldOut && "opacity-70",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="inline-flex h-11 w-14 shrink-0 items-center justify-center overflow-hidden rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-muted)]">
            {thumbnailSrc ? (
              <img
                src={thumbnailSrc}
                alt=""
                width={56}
                height={44}
                loading="lazy"
                className="size-full object-cover"
              />
            ) : (
              <Ticket className="size-4" aria-hidden="true" />
            )}
          </span>

          <div className="min-w-0 flex-1 space-y-0.5">
            {description ? (
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm font-bold tracking-[-0.015em] text-[var(--ev-on-bg)] [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 truncate">{name}</span>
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
              <h3 className="m-0 truncate text-sm font-bold tracking-[-0.015em] text-[var(--ev-on-bg)]">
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

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="ev-tabular text-base font-bold text-[var(--ev-on-bg)]">
            {priceLabel}
          </span>{" "}
          {feeHint ? <span className="text-xs text-[var(--ev-muted)]">{feeHint}</span> : null}
          {pickerSummary ? (
            <p className="ev-tabular mt-0.5 mb-0 truncate text-xs font-medium text-[var(--ev-accent)]">
              {pickerSummary}
            </p>
          ) : null}
        </div>

        <div className="shrink-0">
          {soldOut ? (
            onWaitlist ? (
              <Button size="sm" variant="surface" shape="pill" onClick={onWaitlist} haptic>
                Lista de espera
              </Button>
            ) : (
              <Button size="sm" variant="surface" shape="pill" disabled>
                Agotado
              </Button>
            )
          ) : mode === "picker" ? (
            <Button
              size="sm"
              variant={isSelected ? "tonal" : "surface"}
              shape="pill"
              onClick={onOpenPicker}
              haptic
            >
              {isSelected ? `Editar (${quantity})` : pickerLabel}
            </Button>
          ) : quantity > 0 ? (
            <Stepper
              label={name}
              value={quantity}
              min={0}
              max={maxQuantity}
              onChange={(next) => onQuantityChange?.(next)}
            />
          ) : (
            <Button
              size="sm"
              variant="surface"
              shape="pill"
              leftIcon={<Plus className="size-3.5" aria-hidden="true" />}
              onClick={() => onQuantityChange?.(1)}
              haptic
            >
              Agregar
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}
