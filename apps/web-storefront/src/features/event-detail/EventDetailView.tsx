/**
 * F1-005 — Vista principal SSR de `/e/{slug}` (`@eventos/ui` Brand v2.2.0).
 * Mantiene el bundle inicial de ruta ultraliviano (<= 20 kB gzip) difiriendo
 * `EventLightbox` (`motion`) y `EventPurchasePanel` (`ChoiceGroup`/`Countdown`/`FeeBreakdown`).
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import {
  Breadcrumb,
  Chip,
  DateBadge,
  EventMetaRow,
  HeroFlyer,
  Surface,
  TicketTierRow,
} from "@eventos/ui";
import { MapPin, Share2 } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  computeEventCartPricing,
  parseDateBadgeParts,
  type StorefrontEventDetail,
  type StorefrontPaymentMethod,
} from "./event-pricing";

import type { LockedSeatsSync } from "./EventPurchasePanel";

const EventLightbox = lazy(() => import("./EventLightbox"));
const EventOrganizerSection = lazy(() => import("./EventOrganizerSection"));
const EventPurchasePanel = lazy(() => import("./EventPurchasePanel"));
const EventWaitlistResalePanel = lazy(() => import("./EventWaitlistResalePanel"));
const SeatMapPanel = lazy(() => import("../seat-map/SeatMapPanel"));
const WaitingRoomPanel = lazy(() => import("../waiting-room/WaitingRoomPanel"));

interface EventDetailViewProps {
  readonly detail: StorefrontEventDetail;
}

function formatHumanTimezone(ianaZone: string): string {
  if (ianaZone === "America/Mexico_City") return "Hora del Centro (CDMX)";
  if (ianaZone === "America/Monterrey") return "Hora del Centro (Monterrey)";
  if (ianaZone === "America/Cancun") return "Hora del Sureste (Cancún)";
  if (ianaZone === "America/Tijuana") return "Hora del Pacífico (Tijuana)";
  return ianaZone;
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
    setQueueAdmitted(false);
    setQueuePassToken(null);
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      setWaitingRoomActive(params.get("queue") === "1");
    }
  }, [event.slug]);

  const pricing = useMemo(
    () =>
      computeEventCartPricing({
        detail,
        quantities,
        method,
        appliedPromoCode,
      }),
    [appliedPromoCode, detail, method, quantities],
  );

  const totalSelectedQty = pricing?.totalQty ?? 0;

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

  const formatTierPrice = (priceCents: number): string => {
    if (priceCents <= 0) return "Entrada libre";
    return formatMxnCents(cents(priceCents)).replace(".00", "");
  };

  return (
    <div
      className="relative space-y-6 pb-36 lg:space-y-8 lg:pb-10"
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

      <div className="relative z-1 flex flex-wrap items-center justify-between gap-2">
        <Breadcrumb
          items={[
            { label: "Cartelera", href: "/" },
            { label: event.city, href: `/${event.citySlug}` },
            { label: event.title },
          ]}
        />
        <a
          href={`/o/${event.organizer.slug}`}
          className="ev-btn inline-flex min-h-11 items-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 py-1 text-xs text-[var(--ev-secondary)] no-underline hover:border-[var(--ev-outline)] hover:text-[var(--ev-on-bg)] sm:min-h-9"
        >
          <span>Por</span>
          <strong className="font-semibold text-[var(--ev-on-bg)]">
            {event.organizer.name}
          </strong>
          <span
            aria-hidden="true"
            className="inline-block size-2 rounded-[22%] bg-[var(--ev-brand-signal)]"
          />
        </a>
      </div>

      <div className="relative z-1 grid min-w-0 items-start gap-7 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
        {/* Columna izquierda: Hero LCP, metadatos esenciales, compartir y boletos */}
        <div className="min-w-0 space-y-6">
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
            <div className="flex flex-wrap items-center gap-2.5">
              {isPast ? (
                <Chip tone="neutral">Evento finalizado</Chip>
              ) : (
                <Chip liveDot tone="live">
                  {event.statusLabel ?? "En venta"}
                </Chip>
              )}
              <span className="text-xs text-[var(--ev-muted)]">
                {event.city} · {detail.ageRestriction.split(" ")[0]}
              </span>
            </div>

            <h1
              className="m-0 text-2xl leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--ev-on-bg)] [overflow-wrap:break-word] sm:text-[2.125rem]"
              style={{ textWrap: "balance" }}
            >
              {event.title}
            </h1>

            <p
              className="m-0 text-[0.9375rem] leading-relaxed text-[var(--ev-secondary)]"
              style={{ textWrap: "pretty" }}
            >
              {detail.subtitle}
            </p>
          </header>

          <div className="space-y-2.5">
            <Surface elevation="low" className="min-w-0 space-y-1 p-3 sm:p-4">
              <EventMetaRow
                leading={
                  <DateBadge
                    month={dateParts.month}
                    day={dateParts.day}
                    label={event.dateLabel}
                    tone="surface"
                  />
                }
                title={event.dateLabel}
                subtitle={`${detail.ageRestriction} · ${formatHumanTimezone(event.timezone)}`}
                trailing="none"
              />
              <EventMetaRow
                leading={
                  <span className="inline-flex size-12 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-secondary)]">
                    <MapPin className="size-5" aria-hidden="true" />
                  </span>
                }
                title={event.venue.name}
                subtitle={`${event.venue.addressLine}, ${event.venue.cityLabel} ${event.venue.postalCode}`}
                href={mapsUrl}
                external
                trailing="external"
              />
            </Surface>

            <EventMetaRow
              surface="card"
              onClick={() => void handleShareEvent()}
              leading={
                <span className="inline-flex size-10 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]">
                  <Share2 className="size-4" aria-hidden="true" />
                </span>
              }
              title={shareCopied ? "Enlace copiado al portapapeles" : "Compartir evento"}
              subtitle={shareCopied ? "Listo para enviar por WhatsApp o redes" : "Copia el enlace oficial del show"}
              trailing="chevron"
            />
          </div>

          <section id="tickets-section" aria-labelledby="tickets-heading" className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2
                id="tickets-heading"
                className="m-0 text-xl font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
                style={{ textWrap: "balance" }}
              >
                Boletos
              </h2>
              <span className="ev-tabular text-xs text-[var(--ev-muted)]">
                Máx. {detail.maxTicketsPerOrder} por reserva · Apartado 10 min
              </span>
            </div>

            {!isPast && waitingRoomActive && !queueAdmitted ? (
              <Suspense
                fallback={
                  <Surface elevation="low" className="min-h-[14rem] p-5">
                    <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                      Conectando con la sala de espera oficial…
                    </p>
                  </Surface>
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

            {!isPast ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="open-seat-map-btn"
                  aria-expanded={seatMapOpen}
                  onClick={() => {
                    setSeatMapOpen((prev) => {
                      const next = !prev;
                      setLiveAnnouncement(
                        next
                          ? "Abriendo mapa interactivo de asientos."
                          : "Mapa de asientos cerrado.",
                      );
                      return next;
                    });
                  }}
                  className="ev-btn inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface-low)] px-3.5 py-2 text-xs font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)] sm:min-h-9"
                >
                  <MapPin className="size-3.5 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
                  <span>{seatMapOpen ? "Ocultar mapa de asientos" : "Explorar mapa de asientos"}</span>
                </button>
                <button
                  type="button"
                  data-testid="open-waitlist-resale-btn"
                  aria-expanded={waitlistResaleOpen}
                  onClick={() => {
                    setWaitlistInitialTab(soldOutPhases.length > 0 ? "waitlist" : "resale");
                    setWaitlistResaleOpen((prev) => !prev);
                  }}
                  className="ev-btn inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-transparent px-3.5 py-2 text-xs font-medium text-[var(--ev-secondary)] hover:bg-[var(--ev-surface-low)] hover:text-[var(--ev-on-bg)] sm:min-h-9"
                >
                  <span>
                    {waitlistResaleOpen
                      ? "Ocultar espera y reventa"
                      : soldOutPhases.length > 0
                        ? "Lista de espera y reventa"
                        : "Reventa oficial"}
                  </span>
                </button>
              </div>
            ) : null}

            {waitlistResaleOpen && !isPast ? (
              <Suspense
                fallback={
                  <Surface elevation="low" className="min-h-[12rem] p-5">
                    <p className="m-0 text-sm text-[var(--ev-secondary)]">
                      Cargando lista de espera y reventa oficial…
                    </p>
                  </Surface>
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

            {seatMapOpen && !isPast ? (
              <Suspense
                fallback={
                  <Surface
                    elevation="low"
                    role="status"
                    aria-live="polite"
                    className="min-h-[26rem] space-y-2 p-5"
                  >
                    <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                      Cargando mapa interactivo del recinto…
                    </p>
                    <p className="m-0 text-xs text-[var(--ev-secondary)]">
                      Preparando motor LOD y vista accesible por teclado.
                    </p>
                  </Surface>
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
                <p className="m-0 font-semibold text-[var(--ev-on-bg)]">Este evento ya concluyó</p>
                <p className="mt-1 mb-0 text-xs">
                  Explora próximas fechas de {event.organizer.name} o descubre shows activos en{" "}
                  {event.city}.
                </p>
              </div>
            ) : (
              <div className="space-y-5">
                {detail.ticketTypes.map((ticketType) => {
                  const hasMultiplePhases = ticketType.phases.length > 1;
                  const activePhase = ticketType.phases.find(
                    (p) => p.id === ticketType.activeReleaseId,
                  );

                  return (
                    <div
                      key={ticketType.id}
                      data-ticket-type={ticketType.kind}
                      className="min-w-0 space-y-2.5"
                    >
                      {hasMultiplePhases ? (
                        <div
                          role="group"
                          aria-label={`Fases de ${ticketType.name}`}
                          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1 text-xs text-[var(--ev-muted)]"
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
                            subtitle={`${activePhase.available} disponibles · ${activePhase.note}`}
                            description={ticketType.description}
                            priceLabel={formatTierPrice(activePhase.priceCents)}
                            feeHint={
                              activePhase.priceCents <= 0
                                ? "Sin cargos de servicio"
                                : ticketType.kind === "table"
                                  ? "+ 3% + $5 servicio"
                                  : "+ 5% + $5 servicio"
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
                          subtitle="Sin boletos disponibles por el momento"
                          priceLabel={formatTierPrice(
                            ticketType.phases[0]?.priceCents ?? event.minPriceCents,
                          )}
                          soldOut
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <Suspense
            fallback={
              <section id="organizador" className="min-h-[10rem] space-y-2">
                <h2 className="m-0 text-xl font-semibold tracking-tight text-[var(--ev-on-bg)]">
                  Acerca del evento y garantía directa
                </h2>
                <p className="m-0 text-sm text-[var(--ev-secondary)]">{detail.description}</p>
              </section>
            }
          >
            <EventOrganizerSection detail={detail} />
          </Suspense>
        </div>

        {/* Columna derecha: Panel interactivo lazy con altura reservada (CLS = 0.00) */}
        <aside aria-labelledby="summary-heading" className="min-w-0 lg:sticky lg:top-20">
          <Suspense
            fallback={
              <Surface elevation="low" className="min-h-[14rem] space-y-3 p-4 sm:p-6">
                <h2 id="summary-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
                  Resumen de reserva
                </h2>
                <p className="m-0 text-xs text-[var(--ev-muted)]">
                  Selecciona tus boletos o mesa VIP para calcular el desglose transparente en MXN.
                </p>
              </Surface>
            }
          >
            <EventPurchasePanel
              detail={detail}
              isPast={isPast}
              pricing={pricing}
              method={method}
              onMethodChange={setMethod}
              appliedPromoCode={appliedPromoCode}
              onAppliedPromoChange={setAppliedPromoCode}
              cartRevision={cartRevision}
              lockedSeats={lockedSeats}
              queuePassToken={queuePassToken}
              onOpenSeatMap={() => setSeatMapOpen(true)}
              onAnnounce={setLiveAnnouncement}
            />
          </Suspense>
        </aside>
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
