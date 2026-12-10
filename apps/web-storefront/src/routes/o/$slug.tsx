import { Link, createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy, useMemo } from "react";
import { OrgProfileView } from "../../features/org-profile/OrgProfileView";
import {
  buildOrganizerJsonLd,
  resolvePublicOrganizer,
  serializeOrgJsonLdSafe,
} from "../../features/org-profile/org-data";

const NotFoundEmptyState = lazy(() => import("../../components/NotFoundState"));

const SITE_ORIGIN = "https://eventos.now";

export const Route = createFileRoute("/o/$slug")({
  head: ({ params }) => {
    const slug = params.slug.trim().toLowerCase();
    return {
      meta: [
        { title: `${slug} | eventos.now` },
        { name: "description", content: `Shows y boletos oficiales de ${slug} en eventos.now.` },
      ],
      links: [{ rel: "canonical", href: `${SITE_ORIGIN}/o/${slug}` }],
    };
  },
  component: OrganizerProfileRoute,
});

function OrganizerProfileRoute() {
  const { slug } = Route.useParams();
  const org = useMemo(() => resolvePublicOrganizer(slug), [slug]);
  const jsonLd = useMemo(
    () => (org ? buildOrganizerJsonLd(SITE_ORIGIN, org) : null),
    [org],
  );

  if (!org) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Suspense
          fallback={
            <div className="space-y-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-6 text-center">
              <h1 className="m-0 text-xl font-semibold text-[var(--ev-on-bg)]">
                Organizador no encontrado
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
          dangerouslySetInnerHTML={{ __html: serializeOrgJsonLdSafe(jsonLd) }}
        />
      ) : null}
      <OrgProfileView org={org} origin={SITE_ORIGIN} />
    </>
  );
}
