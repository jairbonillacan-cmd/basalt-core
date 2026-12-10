import { cn } from "../utils/cn";
import { BrandCoreLogo } from "./BrandMark";

export type TrustTierLevel = 1 | 2 | 3;

export interface TrustTierBadgeProps {
  tier: TrustTierLevel;
  /** Compact inline pill for organizer headers & /o/{slug}; card shows full official GRA-40 metadata. */
  variant?: "pill" | "card";
  className?: string;
}

const TIER_SPEC: Record<
  TrustTierLevel,
  { code: string; subtitle: string; footnote: string }
> = {
  1: {
    code: "TIER 1 · ACTIVO",
    subtitle: "Cuenta nueva · Publica hoy",
    footnote: "LÍMITE INICIAL · KYC BÁSICO",
  },
  2: {
    code: "TIER 2 · VERIFICADO",
    subtitle: "Stripe/MP + RFC validado",
    footnote: "BADGE PÚBLICO EN /o/SLUG",
  },
  3: {
    code: "TIER 3 · ESTABLECIDO",
    subtitle: "Dominio custom + CAPI Pro",
    footnote: "LIQUIDACIÓN DIRECTA SIN TOPE",
  },
};

/**
 * Trust Tiers oficiales de eventos.now (derivados 1:1 de docs/brand/kit-producto/svg/trust-tiers-badges.svg).
 */
export function TrustTierBadge({ tier, variant = "pill", className }: TrustTierBadgeProps) {
  const spec = TIER_SPEC[tier];

  const glyph =
    tier === 1 ? (
      <span
        aria-hidden="true"
        className="inline-block size-2.5 shrink-0 rounded-full bg-[var(--ev-muted)]"
      />
    ) : tier === 2 ? (
      <span
        aria-hidden="true"
        className="inline-block size-3 shrink-0 rounded-[22%] bg-[var(--ev-brand-signal)]"
      />
    ) : (
      <BrandCoreLogo variant="mark" tone="mono" size="sm" decorative className="h-3.5" />
    );

  if (variant === "pill") {
    return (
      <span
        className={cn(
          "ev-tabular inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[0.6875rem] leading-none font-bold tracking-wide whitespace-nowrap",
          tier === 1 &&
            "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
          tier === 2 &&
            "border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] text-[var(--ev-success)]",
          tier === 3 &&
            "border-transparent bg-[var(--ev-primary)] text-[var(--ev-on-primary)]",
          className,
        )}
      >
        {glyph}
        <span className="truncate">{spec.code}</span>
      </span>
    );
  }

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between gap-3 rounded-[var(--ev-radius-lg)] border p-4",
        tier === 1 &&
          "border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] text-[var(--ev-on-bg)]",
        tier === 2 &&
          "border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] text-[var(--ev-on-bg)]",
        tier === 3 &&
          "border-transparent bg-[var(--ev-primary)] text-[var(--ev-on-primary)] shadow-[var(--ev-shadow-xs)]",
        className,
      )}
    >
      <div className="flex items-start gap-3">
        <span className="mt-1 inline-flex shrink-0 items-center justify-center">
          {tier === 1 ? (
            <span className="size-4 rounded-full bg-[var(--ev-muted)]" aria-hidden="true" />
          ) : tier === 2 ? (
            <span className="size-4.5 rounded-[22%] bg-[var(--ev-brand-signal)]" aria-hidden="true" />
          ) : (
            <BrandCoreLogo variant="mark" tone="mono" size="sm" decorative className="h-4.5" />
          )}
        </span>
        <div className="min-w-0">
          <p
            className={cn(
              "ev-tabular m-0 truncate text-xs font-bold tracking-wide",
              tier === 2 && "text-[var(--ev-success)]",
            )}
          >
            {spec.code}
          </p>
          <p
            className={cn(
              "mt-0.5 mb-0 text-sm",
              tier === 3 ? "opacity-75" : "text-[var(--ev-secondary)]",
            )}
          >
            {spec.subtitle}
          </p>
        </div>
      </div>

      <p
        className={cn(
          "ev-tabular m-0 text-[0.6875rem] font-semibold tracking-wider",
          tier === 1 && "text-[var(--ev-muted)]",
          tier === 2 && "text-[var(--ev-success)]",
          tier === 3 && "text-[var(--ev-on-primary-signal)]",
        )}
      >
        {spec.footnote}
      </p>
    </div>
  );
}
