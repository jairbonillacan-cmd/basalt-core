import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandCoreLogo, SiteFooter, TopNavbar } from "@eventos/ui";
import { useState } from "react";
import appCss from "../styles/app.css?url";
import { resolveStudioBaseUrl } from "../utils/external-urls";

// Canonical El Timbre Mark v2.2.0 favicon — centro hueco limpio (cero caja verde interior) + punto .now
const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%23070708'/%3E%3Cpath fill-rule='evenodd' fill='%23FFFFFF' d='M16 14h32a6 6 0 0 1 6 6v6a6 6 0 0 0 0 12v6a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6v-6a6 6 0 0 0 0-12v-6a6 6 0 0 1 6-6Zm4 8a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2V24a2 2 0 0 0-2-2H20Z'/%3E%3Crect x='47' y='45' width='7' height='7' rx='1.6' fill='%2300C853'/%3E%3C/svg%3E";

const STUDIO_URL = `${resolveStudioBaseUrl()}/`;

const NAV_SECTIONS = [
  {
    id: "explorar",
    title: "Cartelera",
    links: [
      { id: "home", label: "Explorar shows", description: "Cartelera en vivo en México", href: "/" },
      {
        id: "tickets",
        label: "Mis boletos",
        description: "Billetera QR Ed25519 offline",
        href: "/tickets",
      },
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
        href: STUDIO_URL,
        external: true,
      },
      {
        id: "login",
        label: "Iniciar sesión",
        description: "Passkey FaceID/TouchID u OTP sin contraseña",
        href: "/login",
      },
    ],
  },
] as const;

const FOOTER_COLUMNS = [
  {
    title: "Cartelera",
    links: [
      { label: "Explorar shows", href: "/" },
      { label: "Mis boletos", href: "/tickets" },
      { label: "Iniciar sesión", href: "/login" },
      { label: "Tarifas transparentes", href: "/fees" },
      { label: "Ahorro SPEI", href: "/fees#benchmarks" },
    ],
  },
  {
    title: "Organizadores",
    links: [
      { label: "Promoter Studio", href: STUDIO_URL, external: true },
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
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  return (
    <html lang={locale} data-theme={theme}>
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
            loginHref="/login"
            brand={<BrandCoreLogo variant="horizontal" size="sm" decorative />}
            sections={NAV_SECTIONS}
            trailingSlot={
              <button
                type="button"
                aria-pressed={theme === "light"}
                aria-label={theme === "dark" ? "Cambiar a modo claro Alabastro" : "Cambiar a modo oscuro OLED"}
                onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
                className="ev-btn inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)]"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {theme === "dark" ? (
                    <>
                      <circle cx="12" cy="12" r="4" />
                      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                    </>
                  ) : (
                    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                  )}
                </svg>
              </button>
            }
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
              href: STUDIO_URL,
            }}
            copyright="© 2026 eventos.now · Cobro directo no custodio · México"
          />
        </div>

        <Scripts />
      </body>
    </html>
  );
}
