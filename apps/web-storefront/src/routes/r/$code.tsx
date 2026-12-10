import { Link, createFileRoute } from "@tanstack/react-router";
import { Chip, Surface } from "@eventos/ui";
import { Suspense, lazy, useEffect, useMemo } from "react";
import { resolveRpShortLink } from "../../features/org-profile/org-data";

const NotFoundEmptyState = lazy(() => import("../../components/NotFoundState"));

export const Route = createFileRoute("/r/$code")({
  head: () => ({
    meta: [
      { title: "eventos.now" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: RpRedirectRoute,
});

function RpRedirectRoute() {
  const { code } = Route.useParams();
  const resolved = useMemo(() => resolveRpShortLink(code), [code]);

  useEffect(() => {
    if (!resolved || typeof window === "undefined") return;
    // Navegación same-origin segura si se accede a /r/{code} por transición client-side
    window.location.replace(resolved.targetHref);
  }, [resolved]);

  if (!resolved) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Suspense
          fallback={
            <div className="space-y-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-6 text-center">
              <h1 className="m-0 text-xl font-semibold text-[var(--ev-on-bg)]">
                Enlace de promotor no encontrado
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
    <div className="mx-auto max-w-lg py-10">
      <Surface elevation="lowest" className="space-y-4 p-6 text-center">
        <div className="flex justify-center">
          <Chip liveDot tone="live">
            Enlace verificado RP · {resolved.code}
          </Chip>
        </div>
        <h1 className="m-0 text-xl font-bold tracking-[-0.02em] text-[var(--ev-on-bg)]">
          Redirigiendo a tu evento oficial
        </h1>
        <p className="m-0 text-sm text-[var(--ev-secondary)]">
          Invitación compartida por <strong className="text-[var(--ev-on-bg)]">{resolved.promoterName}</strong>.
          Si la redirección no inicia automáticamente, continúa con el botón.
        </p>
        <div className="pt-1">
          <a
            href={resolved.targetHref}
            className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-5 py-2.5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline"
          >
            Continuar al destino →
          </a>
        </div>
      </Surface>
    </div>
  );
}
