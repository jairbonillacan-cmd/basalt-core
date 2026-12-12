import { BrandCoreLogo } from "@eventos/ui";
import type { StorefrontEventDetail } from "./event-pricing";

interface EventOrganizerSectionProps {
  readonly detail: StorefrontEventDetail;
}

export default function EventOrganizerSection({ detail }: EventOrganizerSectionProps) {
  const { event } = detail;

  return (
    <section
      id="organizador"
      aria-label={`Información de ${event.organizer.name}`}
      className="min-w-0 space-y-5 border-t border-[var(--ev-outline-variant)] pt-6"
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

      <div className="space-y-3 border-t border-[var(--ev-outline-variant)] pt-5 text-center">
        <div
          translate="no"
          className="inline-flex items-center justify-center gap-1.5 text-xs text-[var(--ev-muted)]"
        >
          <span>Powered by</span>
          <BrandCoreLogo variant="horizontal" size="sm" decorative className="h-3.5 text-[var(--ev-on-bg)]" />
        </div>
        <p className="mx-auto m-0 max-w-lg text-[0.75rem] leading-relaxed text-[var(--ev-muted)]">
          El contenido y la organización de este show son responsabilidad de{" "}
          <a
            href={`/o/${event.organizer.slug}`}
            className="font-medium text-[var(--ev-secondary)] no-underline hover:text-[var(--ev-on-bg)] hover:underline"
          >
            {event.organizer.name}
          </a>
          . Los fondos se liquidan directamente al organizador; reembolsos y cambios se gestionan con él.
        </p>
      </div>
    </section>
  );
}
