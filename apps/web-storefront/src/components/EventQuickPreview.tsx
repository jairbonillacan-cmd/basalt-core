import { Link } from "@tanstack/react-router";
import {
  addCents,
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
  type PaymentMethod,
} from "@eventos/ticketing-domain/money";
import { Button, Chip, ChoiceGroup, Dialog, FeeBreakdown, TrustTierBadge } from "@eventos/ui";
import { ArrowRight, Calendar, MapPin } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { StorefrontEvent } from "../data/catalog";

interface EventQuickPreviewProps {
  event: StorefrontEvent | null;
  originEl: HTMLElement | null;
  onClose: () => void;
}

type PreviewMethod = Extract<PaymentMethod, "spei" | "card">;

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setCompact(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return compact;
}

export default function EventQuickPreview({ event, originEl, onClose }: EventQuickPreviewProps) {
  const isMobile = useIsCompactViewport();
  const [tierId, setTierId] = useState<string>("");
  const [quantity, setQuantity] = useState<number>(1);
  const [method, setMethod] = useState<PreviewMethod>("spei");

  useEffect(() => {
    if (!event) return;
    setTierId(event.tiers[0]?.id ?? "");
    setQuantity(1);
    setMethod("spei");
  }, [event]);

  const activeTier = event?.tiers.find((t) => t.id === tierId) ?? event?.tiers[0];
  const isPast = event?.window === "pasado";

  const promo2x1DiscountCents = useMemo(() => {
    if (!activeTier?.promo2x1 || quantity < 2) return cents(0);
    const freeUnits = Math.floor(quantity / 2);
    return cents(activeTier.priceCents * freeUnits);
  }, [activeTier, quantity]);

  const breakdown = useMemo(() => {
    if (!activeTier || isPast) return null;
    return calculateOrderBreakdown({
      items: [{ kind: activeTier.kind, unitPriceCents: cents(activeTier.priceCents), quantity }],
      discountCents: promo2x1DiscountCents,
      method,
    });
  }, [activeTier, isPast, method, promo2x1DiscountCents, quantity]);

  const totalVat = breakdown
    ? addCents(breakdown.platformVatCents, breakdown.gatewayVatCents)
    : cents(0);

  return (
    <Dialog
      open={Boolean(event)}
      onClose={onClose}
      placement={isMobile ? "sheet" : "center"}
      animation={isMobile ? "sheet-slide" : "radial-origin"}
      originEl={isMobile ? null : originEl}
      {...(isMobile ? { snapPoints: ["half", "full"] as const } : {})}
      initialSnap="full"
      title={event?.title ?? "Detalle del evento"}
      {...(event ? { description: `${event.dateLabel} · ${event.venue.name}, ${event.city}` } : {})}
      className="max-w-xl"
      footer={
        event ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Link
              to="/fees"
              onClick={onClose}
              className="text-xs font-medium text-[var(--ev-secondary)] no-underline transition-colors hover:text-[var(--ev-on-bg)]"
            >
              Ver detalle de tarifas MXN →
            </Link>
            <div className="flex items-center gap-2">
              <Button variant="ghost" shape="pill" size="sm" onClick={onClose}>
                Cerrar
              </Button>
              <Link
                to="/e/$slug"
                params={{ slug: event.slug }}
                onClick={onClose}
                className="ev-btn inline-flex min-h-11 items-center gap-1.5 rounded-full bg-[var(--ev-primary)] px-4 py-1.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)] sm:min-h-9"
              >
                <span>{isPast ? "Ver detalle del show" : "Apartar boletos"}</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>
        ) : undefined
      }
    >
      {event ? (
        <div className="space-y-3">
          <div className="relative h-28 w-full overflow-hidden rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] sm:h-32">
            <img
              src={event.imageSrc}
              alt={event.imageAlt}
              width={960}
              height={540}
              className="size-full object-cover"
            />
            <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between gap-2">
              <span className="rounded-full border border-[oklch(1_0_0/0.14)] bg-[oklch(0.1_0_0/0.72)] px-2.5 py-1 text-[0.6875rem] font-semibold tracking-wide text-white uppercase backdrop-blur-md">
                {event.city}
              </span>
              {event.statusLabel && !isPast ? (
                <Chip liveDot={event.statusTag === "live"} tone={event.statusTag === "live" ? "live" : "neutral"}>
                  {event.statusLabel}
                </Chip>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-[var(--ev-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <Calendar className="size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
                {event.dateLabel}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <MapPin className="size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
                {event.venue.name}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Link
                to="/o/$slug"
                params={{ slug: event.organizer.slug }}
                onClick={onClose}
                className="font-medium text-[var(--ev-on-bg)] underline-offset-2 hover:underline"
              >
                {event.organizer.name}
              </Link>
              <TrustTierBadge tier={event.organizer.trustTier} variant="pill" />
            </div>
          </div>

          {!isPast && activeTier && breakdown ? (
            <>
              <div className="space-y-2">
                <span className="block text-xs font-medium text-[var(--ev-muted)]">
                  Selecciona fase o mesa
                </span>
                <div className="grid gap-2">
                  {event.tiers.map((tier) => {
                    const selected = tier.id === activeTier.id;
                    return (
                      <button
                        key={tier.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setTierId(tier.id);
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border px-3.5 py-2.5 text-left transition-colors ${
                          selected
                            ? "border-[var(--ev-primary)] bg-[var(--ev-surface-high)]"
                            : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] hover:bg-[var(--ev-surface-high)]"
                        }`}
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-[var(--ev-on-bg)]">
                            {tier.name}
                          </span>
                          <span className="block truncate text-xs text-[var(--ev-muted)]">
                            {tier.note}
                          </span>
                        </span>
                        <span className="ev-tabular shrink-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                          {formatMxnCents(cents(tier.priceCents))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <ChoiceGroup<PreviewMethod>
                  label="Método de pago"
                  value={method}
                  onChange={(next) => {
                    setMethod(next);
                  }}
                  options={[
                    { value: "spei", label: "SPEI", badge: "$7 fijo" },
                    { value: "card", label: "Tarjeta / Apple Pay" },
                  ]}
                />

                <div role="group" aria-label="Cantidad de boletos" className="inline-flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Disminuir cantidad"
                    disabled={quantity <= 1}
                    onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                    className="inline-flex size-11 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] text-base font-semibold text-[var(--ev-on-bg)] disabled:cursor-not-allowed disabled:opacity-40 sm:size-10"
                  >
                    −
                  </button>
                  <output className="ev-tabular min-w-7 text-center text-sm font-semibold text-[var(--ev-on-bg)]">
                    {quantity}
                  </output>
                  <button
                    type="button"
                    aria-label="Aumentar cantidad"
                    disabled={quantity >= 6}
                    onClick={() => setQuantity((q) => Math.min(6, q + 1))}
                    className="inline-flex size-11 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] text-base font-semibold text-[var(--ev-on-bg)] disabled:cursor-not-allowed disabled:opacity-40 sm:size-10"
                  >
                    +
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {breakdown.speiSavingsCents > 0n ? (
                  <div className="flex justify-end">
                    <Chip tone="success">
                      Ahorras {formatMxnCents(breakdown.speiSavingsCents)} con SPEI
                    </Chip>
                  </div>
                ) : null}

                <FeeBreakdown
                  items={[
                    {
                      id: "base",
                      label: `${quantity}× ${activeTier.name}`,
                      amount: formatMxnCents(breakdown.ticketSubtotalCents),
                    },
                    ...(promo2x1DiscountCents > 0n
                      ? [
                          {
                            id: "promo2x1",
                            label: "Promoción 2×1 automático",
                            amount: `-${formatMxnCents(promo2x1DiscountCents)}`,
                            tone: "discount" as const,
                          },
                        ]
                      : []),
                    {
                      id: "service",
                      label: "Servicio + procesamiento",
                      amount: formatMxnCents(
                        addCents(breakdown.platformFeeCents, breakdown.gatewayFeeCents),
                      ),
                    },
                    {
                      id: "vat",
                      label: "IVA 16% (sobre comisiones)",
                      amount: formatMxnCents(totalVat),
                      tone: "muted",
                    },
                  ]}
                  totalLabel="Total transparente"
                  totalAmount={formatMxnCents(breakdown.buyerTotalCents)}
                  footnote="Cobro directo al organizador · QR Ed25519 verificado sin internet."
                />
              </div>
            </>
          ) : (
            <p className="m-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-4 text-sm text-[var(--ev-secondary)]">
              Este evento ya concluyó. Revisa próximas fechas de {event.organizer.name} en la cartelera.
            </p>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}
