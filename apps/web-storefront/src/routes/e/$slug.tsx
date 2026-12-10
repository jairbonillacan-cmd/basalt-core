import { Link, createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy, useMemo } from "react";
import { EventDetailView } from "../../features/event-detail/EventDetailView";
import {
  buildEventDetailJsonLd,
  resolveStorefrontEventDetail,
  serializeJsonLdSafe,
} from "../../features/event-detail/event-pricing";

const NotFoundEmptyState = lazy(() => import("../../components/NotFoundState"));

const SITE_ORIGIN = "https://eventos.now";

function formatSlugTitle(rawSlug: string): string {
  const words = rawSlug
    .trim()
    .toLowerCase()
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.length > 0 ? words.join(" ") : "Evento";
}

export const Route = createFileRoute("/e/$slug")({
  head: ({ params }) => {
    const slug = params.slug.trim().toLowerCase();
    const label = formatSlugTitle(slug);
    return {
      meta: [
        { title: `${label} · Boletos MXN | eventos.now` },
        {
          name: "description",
          content: `Boletos MXN con IVA 16% explícito y ahorro SPEI para ${label} en eventos.now.`,
        },
      ],
      links: [{ rel: "canonical", href: `${SITE_ORIGIN}/e/${slug}` }],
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
