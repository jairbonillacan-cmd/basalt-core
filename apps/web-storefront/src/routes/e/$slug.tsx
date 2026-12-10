import { Link, createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy, useMemo } from "react";
import { EventDetailView } from "../../features/event-detail/EventDetailView";
import {
  buildEventDetailJsonLd,
  resolveStorefrontEventDetail,
} from "../../features/event-detail/event-pricing";
import { serializeJsonLdSafe } from "../../utils/jsonld-safe";

const NotFoundEmptyState = lazy(() => import("../../components/NotFoundState"));

const SITE_ORIGIN = "https://eventos.now";

export const Route = createFileRoute("/e/$slug")({
  head: ({ params }) => {
    const slug = params.slug.trim().toLowerCase();
    const detail = resolveStorefrontEventDetail(slug);
    if (!detail) {
      return {
        meta: [
          { title: "Evento no encontrado | eventos.now" },
          { name: "description", content: "El evento que buscas no está disponible en eventos.now." },
          { name: "robots", content: "noindex, nofollow" },
        ],
      };
    }

    const { event } = detail;
    const canonical = `${SITE_ORIGIN}/e/${event.slug}`;
    const ogImage = `${SITE_ORIGIN}/og/event/${event.slug}`;
    const title = `${event.title} · Boletos MXN | eventos.now`;
    const description = `${event.dateLabel} en ${event.venue.name}, ${event.city}. Boletos MXN con IVA 16% explícito y ahorro SPEI en eventos.now.`;

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:type", content: "website" },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:url", content: canonical },
        { property: "og:image", content: ogImage },
        { name: "twitter:card", content: "summary_large_image" },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
        { name: "twitter:image", content: ogImage },
      ],
      links: [{ rel: "canonical", href: canonical }],
    };
  },
  component: EventDetailRoute,
});

function EventDetailRoute() {
  const { slug } = Route.useParams();
  const detail = useMemo(() => resolveStorefrontEventDetail(slug), [slug]);
  const jsonLd = useMemo(
    () => (detail ? buildEventDetailJsonLd(SITE_ORIGIN, detail) : null),
    [detail],
  );

  if (!detail) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Suspense
          fallback={
            <div className="space-y-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-6 text-center">
              <h1 className="m-0 text-xl font-semibold text-[var(--ev-on-bg)]">
                Evento no encontrado
              </h1>
              <Link to="/" className="text-sm font-medium text-[var(--ev-accent)]">
                Volver a la cartelera →
              </Link>
            </div>
          }
        >
          <NotFoundEmptyState />
        </Suspense>
      </div>
    );
  }

  return (
    <>
      {jsonLd ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLdSafe(jsonLd) }}
        />
      ) : null}
      <EventDetailView detail={detail} />
    </>
  );
}
