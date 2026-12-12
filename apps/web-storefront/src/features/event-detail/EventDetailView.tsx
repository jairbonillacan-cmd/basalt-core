/**
 * Vista pública `/e/{slug}` (`@eventos/ui` Brand v2.2.0 × calma editorial shows.link).
 * Columna única centrada sin ruido SaaS; paneles secundarios (`EventLightbox`,
 * `EventPurchasePanel`, `SeatMapPanel`, `WaitingRoomPanel`, `EventWaitlistResalePanel`)
 * se cargan de forma diferida bajo demanda.
 */

import {
  Chip,
  DateBadge,
  EventMetaRow,
  HeroFlyer,
  TicketTierRow,
} from "@eventos/ui";
import { ChevronRight, MapPin, Share2 } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  formatTierDisplayPrice,
  parseDateBadgeParts,
  type StorefrontEventDetail,
} from "./event-detail-data";
import type { LockedSeatsSync } from "./EventPurchasePanel";
import type { StorefrontPaymentMethod } from "./event-pricing";

const EventLightbox = lazy(() => import("./EventLightbox"));
const EventOrganizerSection = lazy(() => import("./EventOrganizerSection"));
const EventPurchasePanel = lazy(() => import("./EventPurchasePanel"));
const EventWaitlistResalePanel = lazy(() => import("./EventWaitlistResalePanel"));
const SeatMapPanel = lazy(() => import("../seat-map/SeatMapPanel"));
const WaitingRoomPanel = lazy(() => import("../waiting-room/WaitingRoomPanel"));

interface EventDetailViewProps {
  readonly detail: StorefrontEventDetail;
}

export function EventDetailView({ detail }: EventDetailViewProps) {
  const { event } = detail;
  const isPast = event.window === "pasado";
  const dateParts = useMemo(() => parseDateBadgeParts(event.startsAt), [event.startsAt]);

  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [method, setMethod] = useState<StorefrontPaymentMethod>("spei");
  const [appliedPromoCode, setAppliedPromoCode] = useState<string | null>(null);
  const [cartRevision, setCartRevision] = useState(0);

  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxOrigin, setLightboxOrigin] = useState<HTMLElement | null>(null);
  const [seatMapOpen, setSeatMapOpen] = useState(false);
  const [waitlistResaleOpen, setWaitlistResaleOpen] = useState(false);
  const [waitlistInitialTab, setWaitlistInitialTab] = useState<"waitlist" | "resale">("waitlist");
  const [waitingRoomActive, setWaitingRoomActive] = useState(false);
  const [queueAdmitted, setQueueAdmitted] = useState(false);
  const [queuePassToken, setQueuePassToken] = useState<string | null>(null);
  const [lockedSeats, setLockedSeats] = useState<LockedSeatsSync | null>(null);
  const [purchasePanelActivated, setPurchasePanelActivated] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [shareCopied, setShareCopied] = useState(false);

  useEffect(() => {
    setQuantities({});
    setMethod("spei");
    setAppliedPromoCode(null);
    setCartRevision(0);
    setSeatMapOpen(false);
    setWaitlistResaleOpen(false);
    setLockedSeats(null);
    setPurchasePanelActivated(false);
    setQueueAdmitted(false);
    setQueuePassToken(null);
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      setWaitingRoomActive(params.get("queue") === "1");
    }
  }, [event.slug]);

  const totalSelectedQty = useMemo(
    () => Object.values(quantities).reduce((sum, q) => sum + (q > 0 ? q : 0), 0),
    [quantities],
  );

  useEffect(() => {
    if (totalSelectedQty > 0 || lockedSeats) {
      setPurchasePanelActivated(true);
    }
  }, [lockedSeats, totalSelectedQty]);

  const updatePhaseQuantity = useCallback(
    (phaseId: string, nextQty: number, phaseName: string) => {
      setQuantities((prev) => {
        const currentQty = prev[phaseId] ?? 0;
        const otherQty = Object.entries(prev).reduce(
          (sum, [id, q]) => (id === phaseId ? sum : sum + q),
          0,
        );
        const allowed = Math.max(0, Math.min(nextQty, detail.maxTicketsPerOrder - otherQty));
        if (allowed === currentQty) return prev;
        return { ...prev, [phaseId]: allowed };
      });
      setCartRevision((rev) => rev + 1);
      setLiveAnnouncement(
        nextQty === 0
          ? `Se eliminó ${phaseName} del carrito.`
          : `${phaseName}: ${nextQty} ${nextQty === 1 ? "unidad" : "unidades"} en el carrito.`,
      );
    },
    [detail.maxTicketsPerOrder],
  );

  const handleLockedSeatsChange = useCallback(
    (nextLock: LockedSeatsSync | null) => {
      setLockedSeats(nextLock);
      const preferredType = detail.ticketTypes.find((tt) => tt.activeReleaseId);
      const targetPhaseId = preferredType?.activeReleaseId;
      if (!targetPhaseId) return;

      setQuantities((prev) => {
        if (!nextLock || nextLock.seatLabels.length === 0) {
          const updated = { ...prev };
          delete updated[targetPhaseId];
          return updated;
        }
        return {
          ...prev,
          [targetPhaseId]: Math.min(nextLock.seatLabels.length, detail.maxTicketsPerOrder),
        };
      });
      setCartRevision((rev) => rev + 1);
    },
    [detail.maxTicketsPerOrder, detail.ticketTypes],
  );

  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${event.venue.name}, ${event.venue.addressLine}, ${event.venue.cityLabel}`,
  )}`;

  const handleShareEvent = useCallback(async () => {
    const shareUrl =
      typeof window !== "undefined"
        ? `${window.location.origin}/e/${event.slug}`
        : `https://eventos.now/e/${event.slug}`;
    try {
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.share === "function" &&
        window.matchMedia?.("(pointer: coarse)").matches
      ) {
        await navigator.share({
          title: event.title,
          text: `${event.title} · ${event.dateLabel} en ${event.venue.name}`,
          url: shareUrl,
        });
        setLiveAnnouncement("Evento compartido.");
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
      }
      setShareCopied(true);
      setLiveAnnouncement("Enlace del evento copiado al portapapeles.");
      window.setTimeout(() => setShareCopied(false), 2200);
      void import("../../components/StorefrontToaster").then(({ notifyStorefront }) => {
        notifyStorefront({
          title: "Enlace copiado",
          description: event.title,
          tone: "success",
          durationMs: 2800,
        });
      });
    } catch {
      // Cancelado por el usuario o portapapeles bloqueado
    }
  }, [event.dateLabel, event.slug, event.title, event.venue.name]);

  const soldOutPhases = useMemo(
    () =>
      detail.ticketTypes.flatMap((tt) =>
        tt.phases
          .filter((p) => p.status === "sold_out" || p.available === 0)
          .map((p) => ({ id: p.id, name: p.name })),
      ),
    [detail.ticketTypes],
  );

  const [dateDayPart, dateTimePart] = event.dateLabel.split(" · ");

  return (
    <div
      className={`relative mx-auto w-full max-w-[38rem] space-y-6 ${totalSelectedQty > 0 ? "pb-36 lg:pb-10" : "pb-10"}`}
      style={
        event.accentColor
          ? ({ "--ev-event-tint": event.accentColor } as CSSProperties)
          : undefined
      }
    >
      <div className="ev-event-backdrop" aria-hidden="true" />

      <p role="status" aria-live="polite" aria-atomic="true" className="ev-sr-only">
        {liveAnnouncement}
      </p>

      {/* Organizador centrado sobre el flyer (sin breadcrumbs ni barras ruidosas) */}
      <div className="relative z-1 flex justify-center">
        <a
          href={`/o/${event.organizer.slug}`}
          className="ev-btn inline-flex min-h-10 items-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3.5 py-1.5 text-xs text-[var(--ev-secondary)] no-underline hover:border-[var(--ev-outline)] hover:text-[var(--ev-on-bg)]"
        >
          <span
            aria-hidden="true"
            className="inline-block size-2 rounded-[22%] bg-[var(--ev-brand-signal)]"
          />
          <span>Presentado por</span>
          <strong className="font-semibold text-[var(--ev-on-bg)]">
            {event.organizer.name}
          </strong>
          <ChevronRight className="size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
        </a>
      </div>

      {/* Columna editorial única */}
      <div className="relative z-1 min-w-0 space-y-6">
        <HeroFlyer
          src={event.imageSrc}
          alt={event.imageAlt}
          accentColor={event.accentColor}
          onExpand={(el) => {
            setLightboxOrigin(el);
            setLightboxOpen(true);
          }}
          expandLabel={`Ampliar flyer de ${event.title}`}
        />

        <header className="ev-stage-enter min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {isPast ? (
              <Chip tone="neutral">Finalizado</Chip>
            ) : event.statusLabel ? (
              <Chip liveDot={event.statusTag === "live"} tone={event.statusTag === "live" ? "live" : "neutral"}>
                {event.statusLabel}
              </Chip>
            ) : null}
            <Chip tone="neutral">{event.city}</Chip>
            <Chip tone="neutral">{detail.ageRestriction.split(" ")[0]}</Chip>
          </div>

          <h1
            className="m-0 text-2xl leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--ev-on-bg)] [overflow-wrap:break-word] sm:text-[2rem]"
            style={{ textWrap: "balance" }}
          >
            {event.title}
          </h1>
        </header>

        {/* Fecha, lugar y compartir — limpios y sin caja contenedora pesada */}
        <div className="space-y-1">
          <EventMetaRow
            leading={
              <DateBadge
                month={dateParts.month}
                day={dateParts.day}
                label={event.dateLabel}
                tone="surface"
              />
            }
            title={dateDayPart ?? event.dateLabel}
            subtitle={dateTimePart ?? detail.ageRestriction}
            trailing="none"
          />
          <EventMetaRow
            leading={
              <span className="inline-flex size-12 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-secondary)]">
                <MapPin className="size-5" aria-hidden="true" />
              </span>
            }
            title={event.venue.name}
            subtitle={event.venue.cityLabel}
            href={mapsUrl}
            external
            trailing="external"
          />
          <div className="pt-2">
            <button
              type="button"
              onClick={() => void handleShareEvent()}
              className="ev-btn flex min-h-12 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] px-4 py-2.5 text-sm font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
            >
              <span className="inline-flex items-center gap-2.5">
                <Share2 className="size-4 text-[var(--ev-secondary)]" aria-hidden="true" />
                <span>{shareCopied ? "Enlace copiado" : "Compartir show"}</span>
              </span>
              <ChevronRight className="size-4 text-[var(--ev-muted)]" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Sección de Boletos */}
        <section id="tickets-section" aria-labelledby="tickets-heading" className="min-w-0 space-y-4 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="tickets-heading"
              className="m-0 text-xl font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
            >
              Boletos
            </h2>
            {!isPast ? (
              <button
                type="button"
                data-testid="open-seat-map-btn"
                aria-expanded={seatMapOpen}
                onClick={() => {
                  setSeatMapOpen((prev) => {
                    const next = !prev;
                    setLiveAnnouncement(
                      next ? "Abriendo mapa de asientos." : "Mapa de asientos cerrado.",
                    );
                    return next;
                  });
                }}
                className="ev-btn inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]"
              >
                <MapPin className="size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
                <span>{seatMapOpen ? "Ocultar mapa" : "Ver mapa"}</span>
              </button>
            ) : null}
          </div>

          {!isPast && waitingRoomActive && !queueAdmitted ? (
            <Suspense
              fallback={
                <div className="min-h-[12rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-5">
                  <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)]">
                    Conectando con la sala de espera…
                  </p>
                </div>
              }
            >
              <WaitingRoomPanel
                eventId={event.id}
                eventTitle={event.title}
                onEnterCheckout={(token) => {
                  setQueuePassToken(token);
                  setQueueAdmitted(true);
                  setLiveAnnouncement("Pase de fila verificado. Ya puedes elegir tus boletos.");
                }}
              />
            </Suspense>
          ) : null}

          {seatMapOpen && !isPast ? (
            <Suspense
              fallback={
                <div
                  role="status"
                  aria-live="polite"
                  className="min-h-[22rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-5"
                >
                  <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)]">
                    Cargando mapa del recinto…
                  </p>
                </div>
              }
            >
              <SeatMapPanel
                eventId={event.id}
                eventTitle={event.title}
                venueName={event.venue.name}
                maxSelectableSeats={detail.maxTicketsPerOrder}
                onClose={() => {
                  setSeatMapOpen(false);
                  setLiveAnnouncement("Mapa de asientos cerrado.");
                }}
                onAnnounce={setLiveAnnouncement}
                onLockedSeatsChange={handleLockedSeatsChange}
              />
            </Suspense>
          ) : null}

          {isPast ? (
            <div
              role="status"
              className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4 text-sm text-[var(--ev-secondary)]"
            >
              Este evento ya concluyó.
            </div>
          ) : (
            <div className="space-y-3.5">
              {detail.ticketTypes.map((ticketType) => {
                const hasMultiplePhases = ticketType.phases.length > 1;
                const activePhase = ticketType.phases.find(
                  (p) => p.id === ticketType.activeReleaseId,
                );

                return (
                  <div
                    key={ticketType.id}
                    data-ticket-type={ticketType.kind}
                    className="min-w-0 space-y-2"
                  >
                    {hasMultiplePhases ? (
                      <div
                        role="group"
                        aria-label={`Fases de ${ticketType.name}`}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-[var(--ev-muted)]"
                      >
                        {ticketType.phases.map((phase) => (
                          <span
                            key={phase.id}
                            data-phase-status={phase.status}
                            data-auto-advance={phase.autoAdvanced ? "true" : undefined}
                            className={
                              phase.status === "active"
                                ? "ev-tabular inline-flex items-center gap-1.5 font-medium text-[var(--ev-success)]"
                                : phase.status === "sold_out" || phase.status === "ended"
                                  ? "ev-tabular inline-flex items-center gap-1 text-[var(--ev-muted)] line-through"
                                  : "ev-tabular inline-flex items-center gap-1 text-[var(--ev-secondary)]"
                            }
                          >
                            {phase.status === "active" ? (
                              <span
                                aria-hidden="true"
                                className="inline-block size-1.5 rounded-[22%] bg-current"
                              />
                            ) : null}
                            {phase.name.replace(`${ticketType.name} · `, "")}
                            {phase.status === "sold_out"
                              ? " · Agotada"
                              : phase.status === "active"
                                ? " · Activa"
                                : " · Próxima"}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {activePhase ? (
                      <div data-tier-id={activePhase.id} data-tier-kind={ticketType.kind}>
                        <TicketTierRow
                          name={activePhase.name}
                          subtitle={activePhase.note}
                          description={ticketType.description}
                          priceLabel={formatTierDisplayPrice(activePhase.priceCents)}
                          feeHint={
                            activePhase.priceCents <= 0 ? "Sin cargos" : "+ cargos"
                          }
                          badge={
                            activePhase.promo2x1
                              ? { label: "2x1 en pares", tone: "success" }
                              : ticketType.kind === "table"
                                ? { label: `Mesa ${ticketType.seatsPerUnit} pax`, tone: "accent" }
                                : activePhase.available <= 5
                                  ? { label: `Últimos ${activePhase.available}`, tone: "neutral" }
                                  : undefined
                          }
                          quantity={quantities[activePhase.id] ?? 0}
                          maxQuantity={Math.min(
                            activePhase.maxPerOrder,
                            activePhase.available,
                            detail.maxTicketsPerOrder -
                              (totalSelectedQty - (quantities[activePhase.id] ?? 0)),
                          )}
                          onQuantityChange={(next) =>
                            updatePhaseQuantity(activePhase.id, next, activePhase.name)
                          }
                        />
                      </div>
                    ) : (
                      <TicketTierRow
                        name={ticketType.name}
                        subtitle="Agotado"
                        priceLabel={formatTierDisplayPrice(
                          ticketType.phases[0]?.priceCents ?? event.minPriceCents,
                        )}
                        soldOut
                      />
                    )}
                  </div>
                );
              })}

              {soldOutPhases.length > 0 ? (
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="open-waitlist-resale-btn"
                    aria-expanded={waitlistResaleOpen}
                    onClick={() => {
                      setWaitlistInitialTab("waitlist");
                      setWaitlistResaleOpen((prev) => !prev);
                    }}
                    className="inline-flex min-h-10 cursor-pointer items-center gap-1 border-0 bg-transparent px-1 text-xs font-medium text-[var(--ev-secondary)] hover:text-[var(--ev-on-bg)]"
                  >
                    <span>
                      {waitlistResaleOpen ? "Ocultar lista de espera y reventa" : "Lista de espera y reventa oficial"}
                    </span>
                    <ChevronRight
                      className={`size-3.5 transition-transform duration-150 ${waitlistResaleOpen ? "rotate-90" : ""}`}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              ) : null}

              {waitlistResaleOpen ? (
                <Suspense
                  fallback={
                    <div className="min-h-[10rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4">
                      <p className="m-0 text-sm text-[var(--ev-secondary)]">
                        Cargando lista de espera…
                      </p>
                    </div>
                  }
                >
                  <EventWaitlistResalePanel
                    eventId={event.id}
                    eventSlug={event.slug}
                    eventTitle={event.title}
                    soldOutPhases={soldOutPhases}
                    initialTab={waitlistInitialTab}
                    onAnnounce={setLiveAnnouncement}
                  />
                </Suspense>
              ) : null}
            </div>
          )}
        </section>

        {/* Checkout interactivo: se carga y aparece suavemente solo al seleccionar boletos */}
        {purchasePanelActivated ? (
          <Suspense fallback={null}>
            <EventPurchasePanel
              detail={detail}
              isPast={isPast}
              quantities={quantities}
              method={method}
              onMethodChange={setMethod}
              appliedPromoCode={appliedPromoCode}
              onAppliedPromoChange={setAppliedPromoCode}
              cartRevision={cartRevision}
              lockedSeats={lockedSeats}
              queuePassToken={queuePassToken}
              onAnnounce={setLiveAnnouncement}
            />
          </Suspense>
        ) : null}

        <Suspense fallback={null}>
          <EventOrganizerSection detail={detail} />
        </Suspense>
      </div>

      {lightboxOpen ? (
        <Suspense fallback={null}>
          <EventLightbox
            open={lightboxOpen}
            onClose={() => setLightboxOpen(false)}
            src={event.imageSrc}
            alt={event.imageAlt}
            caption={
              event.title.toLowerCase().includes(event.venue.name.toLowerCase())
                ? event.title
                : `${event.title} · ${event.venue.name}`
            }
            originEl={lightboxOrigin}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
