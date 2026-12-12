import type { StorefrontEventDetail } from "./event-pricing";

interface EventOrganizerSectionProps {
  readonly detail: StorefrontEventDetail;
}

export default function EventOrganizerSection({ detail }: EventOrganizerSectionProps) {
  const { event } = detail;

  if (!detail.description && detail.lineup.length === 0) {
    return null;
  }

  return (
    <section
      id="organizador"
      aria-label={`Información de ${event.organizer.name}`}
      className="min-w-0 space-y-4 border-t border-[var(--ev-outline-variant)] pt-6"
    >
      {detail.description ? (
        <p
          className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]"
          style={{ textWrap: "pretty" }}
        >
          {detail.description}
        </p>
      ) : null}

      {detail.lineup.length > 0 ? (
        <p className="m-0 text-xs leading-relaxed text-[var(--ev-muted)]">
          <span className="font-medium text-[var(--ev-secondary)]">Lineup · </span>
          {detail.lineup.join(" · ")}
        </p>
      ) : null}
    </section>
  );
}
