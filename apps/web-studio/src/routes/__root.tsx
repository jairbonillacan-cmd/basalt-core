import { HeadContent, Link, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandLogo } from "@eventos/ui";
import appCss from "../styles/app.css?url";
import { resolveStorefrontBaseUrl } from "../utils/external-urls";

// Canonical El Timbre Mark v2.2.0 favicon — centro hueco limpio (cero caja verde interior) + punto .now
const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%23070708'/%3E%3Cpath fill-rule='evenodd' fill='%23FFFFFF' d='M16 14h32a6 6 0 0 1 6 6v6a6 6 0 0 0 0 12v6a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6v-6a6 6 0 0 0 0-12v-6a6 6 0 0 1 6-6Zm4 8a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2V24a2 2 0 0 0-2-2H20Z'/%3E%3Crect x='47' y='45' width='7' height='7' rx='1.6' fill='%2300C853'/%3E%3C/svg%3E";

const STOREFRONT_FEES_URL = `${resolveStorefrontBaseUrl()}/fees`;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0" },
      { name: "color-scheme", content: "dark light" },
      { name: "text-scale", content: "scale" },
      { title: "eventos.now Studio — Panel Operativo 0ms" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: FAVICON_DATA_URI },
    ],
  }),
  component: StudioRootLayout,
});

function StudioRootLayout() {
  return (
    <html lang="es-MX" data-theme="dark" data-motion="studio">
      <head>
        <HeadContent />
      </head>
      <body>
        <a href="#studio-main" className="ev-skip-link">
          Saltar al contenido principal
        </a>

        <div className="mx-auto flex min-h-[100svh] max-w-6xl flex-col gap-6 px-4 py-5 sm:px-6">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--ev-outline-variant)] pb-4">
            <Link
              to="/"
              aria-label="Inicio de Promoter Studio"
              className="inline-flex shrink-0 items-center text-[var(--ev-on-bg)] no-underline"
            >
              <BrandLogo variant="studio" size="sm" decorative />
            </Link>

            <nav aria-label="Navegación principal de Studio" className="flex flex-wrap items-center gap-2">
              <Link
                to="/"
                activeOptions={{ exact: true }}
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                Dashboard
              </Link>
              <Link
                to="/events"
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                Eventos
              </Link>
              <Link
                to="/crm"
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                CRM
              </Link>
              <Link
                to="/box-office"
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                Taquilla
              </Link>
              <Link
                to="/events/flyer-copilot"
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                Copiloto IA
              </Link>
              <Link
                to="/onboarding"
                activeProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline",
                }}
                inactiveProps={{
                  className:
                    "inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]",
                }}
              >
                Onboarding
              </Link>
              <a
                href={STOREFRONT_FEES_URL}
                className="inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline)] px-4 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface)]"
              >
                Ver Storefront Público
              </a>
            </nav>
          </header>

          <main id="studio-main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
            <Outlet />
          </main>
        </div>
        <Scripts />
      </body>
    </html>
  );
}
