import { Link, createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy, useMemo } from "react";
import { OrgProfileView } from "../../features/org-profile/OrgProfileView";
import {
  buildOrganizerJsonLd,
  resolvePublicOrganizer,
} from "../../features/org-profile/org-data";
import { serializeJsonLdSafe } from "../../utils/jsonld-safe";

const NotFoundEmptyState = lazy(() => import("../../components/NotFoundState"));

const SITE_ORIGIN = "https://eventos.now";

export const Route = createFileRoute("/o/$slug")({
  head: ({ params }) => {
    const slug = params.slug.trim().toLowerCase();
    const org = resolvePublicOrganizer(slug);
    if (!org) {
      return {
        meta: [
          { title: "Organizador no encontrado | eventos.now" },
          { name: "description", content: "El perfil de organizador que buscas no existe en eventos.now." },
          { name: "robots", content: "noindex, nofollow" },
        ],
      };
    }

    const canonical = `${SITE_ORIGIN}/o/${org.slug}`;
    const ogImage = `${SITE_ORIGIN}/og/org/${org.slug}`;
    const title = `${org.name} | eventos.now`;
    const description = org.bio;

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:type", content: "profile" },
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
          dangerouslySetInnerHTML={{ __html: serializeJsonLdSafe(jsonLd) }}
        />
      ) : null}
      <OrgProfileView org={org} origin={SITE_ORIGIN} />
    </>
  );
}
