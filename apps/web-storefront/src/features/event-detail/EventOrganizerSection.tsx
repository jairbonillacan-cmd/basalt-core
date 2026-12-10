import { Chip, Details, OrganizerPill, TrustTierBadge } from "@eventos/ui";
import type { StorefrontEventDetail } from "./event-pricing";

interface EventOrganizerSectionProps {
  readonly detail: StorefrontEventDetail;
}

export default function EventOrganizerSection({ detail }: EventOrganizerSectionProps) {
  const { event } = detail;

  return (
    <section id="organizador" aria-labelledby="event-about-heading" className="min-w-0 space-y-4">
      <h2
        id="event-about-heading"
        className="m-0 text-xl font-semibold tracking-tight text-[var(--ev-on-bg)]"
      >
        Acerca del evento y garantía directa
      </h2>

      <div className="flex flex-wrap items-center gap-2.5">
        <OrganizerPill
          organizers={[{ id: event.organizer.id, name: event.organizer.name }]}
          prefix="Organizado por"
          href={`/o/${event.organizer.slug}`}
        />
        <TrustTierBadge tier={event.organizer.trustTier} variant="pill" />
      </div>

      <p
        className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]"
        style={{ textWrap: "pretty" }}
      >
        {detail.description}
      </p>

      {detail.lineup.length > 0 ? (
        <div role="group" className="flex flex-wrap gap-2" aria-label="Lineup confirmado">
          {detail.lineup.map((artist) => (
            <Chip key={artist} tone="neutral">
              {artist}
            </Chip>
          ))}
        </div>
      ) : null}

      <TrustTierBadge tier={event.organizer.trustTier} variant="card" />

      <div className="space-y-2.5">
        <Details
          groupName="event-faq"
          summary="¿Cómo funciona el bloqueo atómico de 10 minutos?"
        >
          Al presionar «Reservar lugares (10 min)», nuestro coordinador en Edge aparta tu inventario
          de forma exclusiva durante 10:00 minutos sin sobreventa. Si no completas el pago a tiempo,
          los boletos se liberan automáticamente al catálogo.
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
