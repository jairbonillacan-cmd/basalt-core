import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandLogo, TrustTierBadge } from "@eventos/ui";
import appCss from "../styles/app.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0" },
      { name: "color-scheme", content: "dark light" },
      { name: "text-scale", content: "scale" },
      { title: "eventos.now Studio — Panel Operativo 0ms" },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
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
        <div className="mx-auto flex min-h-[100svh] max-w-6xl flex-col gap-6 px-4 py-5 sm:px-6">
          <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--ev-outline-variant)] pb-4">
            <BrandLogo variant="studio" size="sm" />
            <div className="flex items-center gap-3">
              <TrustTierBadge tier={1} variant="pill" />
              <a
                href="http://localhost:3000/fees"
                className="inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline)] px-4 text-xs font-medium text-[var(--ev-on-bg)] no-underline"
              >
                Ver Storefront Público
              </a>
            </div>
          </header>

          <main id="studio-main" tabIndex={-1} className="flex-1 outline-none">
            <Outlet />
          </main>
        </div>
        <Scripts />
      </body>
    </html>
  );
}
