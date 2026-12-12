import { Chip, Details, TrustTierBadge } from "@eventos/ui";
import type { StorefrontEventDetail } from "./event-pricing";

interface EventOrganizerSectionProps {
  readonly detail: StorefrontEventDetail;
}

export default function EventOrganizerSection({ detail }: EventOrganizerSectionProps) {
  const { event } = detail;

  return (
    <section
      id="organizador"
      aria-labelledby="event-about-heading"
      className="min-w-0 space-y-5 border-t border-[var(--ev-outline-variant)] pt-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2
            id="event-about-heading"
            className="m-0 text-xl font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
          >
            Acerca del show
          </h2>
          <TrustTierBadge tier={event.organizer.trustTier} variant="pill" />
        </div>
        <a
          href={`/o/${event.organizer.slug}`}
          className="inline-flex min-h-11 items-center text-xs font-medium text-[var(--ev-secondary)] no-underline hover:text-[var(--ev-on-bg)] sm:min-h-9"
        >
          Ver perfil de {event.organizer.name} →
        </a>
      </div>

      <p
        className="m-0 text-[0.9375rem] leading-relaxed text-[var(--ev-secondary)]"
        style={{ textWrap: "pretty" }}
      >
        {detail.description}
      </p>

      {detail.lineup.length > 0 ? (
        <div className="space-y-2">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Lineup confirmado</p>
          <div role="group" className="flex flex-wrap gap-2" aria-label="Lineup confirmado">
            {detail.lineup.map((artist) => (
              <Chip key={artist} tone="neutral">
                {artist}
              </Chip>
            ))}
          </div>
        </div>
      ) : null}

      <div className="space-y-2.5">
        <Details
          groupName="event-faq"
          summary="¿Cómo funciona la reserva garantizada de 10 minutos?"
        >
          Al presionar «Reservar lugares (10 min)», apartamos tus boletos de forma exclusiva
          durante 10:00 minutos sin sobreventa. Si no completas el pago a tiempo, los lugares se
          liberan automáticamente al catálogo.
        </Details>
        <Details groupName="event-faq" summary="Transparencia PROFECO y reembolsos directos">
          El cargo nominal del boleto se liquida directamente a la cuenta conectada de{" "}
          {event.organizer.name}, responsable de cancelaciones y reembolsos (máximo 30 días
          naturales). El IVA del 16 % se calcula exclusivamente sobre comisiones de servicio y
          procesamiento.
        </Details>
      </div>
    </section>
  );
}
