import { Link, createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy } from "react";
import { TaxonomyPage } from "./taxonomy/-TaxonomyPage";
import { resolveTaxonomyMeta } from "./taxonomy/-meta";
import { resolveTaxonomyPath } from "./taxonomy/-resolver";

const NotFoundEmptyState = lazy(() => import("../components/NotFoundState"));

const SITE_ORIGIN = "https://eventos.now";

export const Route = createFileRoute("/$")({
  head: ({ params }) => {
    const resolved = resolveTaxonomyMeta(params._splat ?? "");
    if (!resolved) {
      return {
        meta: [
          { title: "Página no encontrada | eventos.now" },
          { name: "robots", content: "noindex, nofollow" },
        ],
      };
    }

    return {
      meta: [
        { title: resolved.title },
        { name: "description", content: resolved.description },
      ],
      links: [{ rel: "canonical", href: `${SITE_ORIGIN}${resolved.canonicalPath}` }],
    };
  },
  component: TaxonomyCatchAllRoute,
});

function TaxonomyCatchAllRoute() {
  const { _splat } = Route.useParams();
  const resolved = resolveTaxonomyPath(_splat ?? "");

  if (!resolved) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Suspense
          fallback={
            <div className="space-y-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-6 text-center">
              <h1 className="m-0 text-xl font-semibold text-[var(--ev-on-bg)]">
                No encontramos esta ruta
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

  return <TaxonomyPage resolved={resolved} origin={SITE_ORIGIN} />;
}
