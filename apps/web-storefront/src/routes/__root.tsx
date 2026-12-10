import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandLogo, SiteFooter, TopNavbar } from "@eventos/ui";
import { useState } from "react";
import appCss from "../styles/app.css?url";

const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%23070708'/%3E%3Cpath fill-rule='evenodd' fill='%23FFFFFF' d='M16 14h32a6 6 0 0 1 6 6v6a6 6 0 0 0 0 12v6a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6v-6a6 6 0 0 0 0-12v-6a6 6 0 0 1 6-6Zm4 8a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2V24a2 2 0 0 0-2-2H20Z'/%3E%3Crect x='27' y='27' width='10' height='10' rx='2.2' fill='%2300C853'/%3E%3C/svg%3E";

const NAV_SECTIONS = [
  {
    id: "explorar",
    title: "Cartelera",
    links: [
      { id: "home", label: "Explorar shows", description: "Cartelera en vivo en México", href: "/" },
      {
        id: "fees",
        label: "Tarifas transparentes",
        description: "Simulador MXN + IVA 16% + ahorro SPEI",
        href: "/fees",
      },
    ],
  },
  {
    id: "promotores",
    title: "Organizadores",
    links: [
      {
        id: "studio",
        label: "Promoter Studio",
        description: "Panel aislado 0ms para productoras",
        href: "http://localhost:3001/",
        external: true,
      },
    ],
  },
] as const;

const FOOTER_COLUMNS = [
  {
    title: "Cartelera",
    links: [
      { label: "Explorar shows", href: "/" },
      { label: "Tarifas transparentes", href: "/fees" },
      { label: "Ahorro SPEI", href: "/fees#benchmarks" },
    ],
  },
  {
    title: "Organizadores",
    links: [
      { label: "Promoter Studio", href: "http://localhost:3001/", external: true },
      { label: "Cobro directo no custodio", href: "/fees#profeco-faq" },
      { label: "Cumplimiento PROFECO", href: "/fees#profeco-faq" },
    ],
  },
] as const;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0" },
      { name: "color-scheme", content: "dark light" },
      { name: "text-scale", content: "scale" },
      { title: "eventos.now — Boletera no custodia y tarifas transparentes" },
      {
        name: "description",
        content:
          "Boletos en segundos con cobro directo al instante para organizadores en México. Cero cargos ocultos, IVA 16% desglosado y ahorro SPEI.",
      },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: FAVICON_DATA_URI },
    ],
  }),
  component: StorefrontRootLayout,
});

function StorefrontRootLayout() {
  const [locale, setLocale] = useState("es-MX");

  return (
    <html lang="es-MX" data-theme="dark">
      <head>
        <HeadContent />
      </head>
      <body>
        <a href="#main-content" className="ev-skip-link">
          Saltar al contenido principal
        </a>

        <div className="mx-auto flex min-h-[100svh] max-w-[82rem] flex-col gap-6 px-4 pt-3 pb-10 sm:px-6 lg:px-8">
          <TopNavbar
            stickyFold
            brandHref="/"
            brand={<BrandLogo variant="horizontal" size="sm" decorative />}
            sections={NAV_SECTIONS}
            promoCta={{
              prefix: "Sin cargos ocultos ·",
              label: "Simular tarifas",
              href: "/fees",
            }}
          />

          <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 outline-none">
            <Outlet />
          </main>

          <SiteFooter
            showPoweredBy
            columns={FOOTER_COLUMNS}
            locale={locale}
            onLocaleChange={setLocale}
            promoterCta={{
              prefix: "¿Organizas shows en México?",
              label: "Abre Promoter Studio",
              href: "http://localhost:3001/",
            }}
            copyright="© 2026 eventos.now · Cobro directo no custodio · México"
          />
        </div>

        <Scripts />
      </body>
    </html>
  );
}
