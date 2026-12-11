import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandCoreLogo, SiteFooter, TopNavbar, type NavMenuSection } from "@eventos/ui";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import appCss from "../styles/app.css?url";
import { resolveStudioBaseUrl } from "../utils/external-urls";

const LazyStorefrontToaster = lazy(() => import("../components/StorefrontToaster"));

interface ClientSessionUser {
  readonly id: string;
  readonly fullName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
}

function parseSessionUser(payload: unknown): ClientSessionUser | null {
  if (!payload || typeof payload !== "object") return null;
  if (Reflect.get(payload, "authenticated") !== true) return null;
  const user: unknown = Reflect.get(payload, "user");
  if (!user || typeof user !== "object") return null;
  const id: unknown = Reflect.get(user, "id");
  const fullName: unknown = Reflect.get(user, "fullName");
  const email: unknown = Reflect.get(user, "email");
  const avatarUrl: unknown = Reflect.get(user, "avatarUrl");
  if (typeof id !== "string" || typeof fullName !== "string") return null;
  return {
    id,
    fullName,
    email: typeof email === "string" ? email : null,
    avatarUrl: typeof avatarUrl === "string" ? avatarUrl : null,
  };
}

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
        description: "Tus entradas verificadas sin señal",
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
        description: "Panel operativo para productoras",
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
  {
    title: "Legal y Privacidad",
    links: [
      { label: "Aviso de Privacidad (LFPDPPP)", href: "/privacy" },
      { label: "Términos de uso", href: "/terms" },
      { label: "Cancelar suscripción ARCO", href: "/unsubscribe" },
    ],
  },
] as const;

const THEME_STORAGE_KEY = "ev_theme";
const THEME_INIT_SCRIPT =
  "(function(){try{var t=localStorage.getItem('ev_theme');if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t);}}catch(e){}})();";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content",
      },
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
    scripts: [{ children: THEME_INIT_SCRIPT }],
  }),
  component: StorefrontRootLayout,
});

function StorefrontRootLayout() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [sessionUser, setSessionUser] = useState<ClientSessionUser | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "light" || saved === "dark") {
        setTheme(saved);
      }
    } catch {
      // storage no disponible
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // noop
      }
      const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])')
        ?? document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (meta) {
        meta.content = next === "light" ? "#FBF9FC" : "#000000";
      }
      return next;
    });
  }, []);

  const refreshSession = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/v1/auth/session", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        setSessionUser(null);
        return;
      }
      const data: unknown = await res.json().catch(() => null);
      setSessionUser(parseSessionUser(data));
    } catch {
      // Silencioso en caso de aborto o red intermitente
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refreshSession(controller.signal);
    const onAuthChanged = () => {
      void refreshSession();
    };
    window.addEventListener("ev:auth-changed", onAuthChanged);
    return () => {
      controller.abort();
      window.removeEventListener("ev:auth-changed", onAuthChanged);
    };
  }, [refreshSession]);

  const handleLogout = useCallback(() => {
    void fetch("/api/v1/auth/logout", {
      method: "POST",
      credentials: "include",
    })
      .then((res) => res.body?.cancel().catch(() => undefined))
      .catch(() => undefined)
      .finally(() => {
        setSessionUser(null);
        window.dispatchEvent(new CustomEvent("ev:auth-changed"));
      });
  }, []);

  const navSections = useMemo<readonly NavMenuSection[]>(() => {
    if (!sessionUser) return NAV_SECTIONS;
    return [
      NAV_SECTIONS[0],
      {
        id: "cuenta",
        title: "Mi cuenta",
        links: [
          {
            id: "studio",
            label: "Promoter Studio",
            description: "Panel operativo para organizadores",
            href: STUDIO_URL,
            external: true,
          },
          {
            id: "logout",
            label: "Cerrar sesión",
            description: sessionUser.email ?? sessionUser.fullName,
            onClick: handleLogout,
          },
        ],
      },
    ];
  }, [handleLogout, sessionUser]);

  return (
    <html lang="es-MX" data-theme={theme} suppressHydrationWarning>
      <head>
        <HeadContent />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#000000" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#FBF9FC" />
      </head>
      <body>
        <a href="#main-content" className="ev-skip-link">
          Saltar al contenido principal
        </a>

        <div className="flex min-h-[100svh] flex-col">
          <TopNavbar
            variant="bar"
            stickyFold
            brandHref="/"
            loginHref="/login"
            user={
              sessionUser
                ? {
                    name: sessionUser.fullName,
                    ...(sessionUser.email ? { email: sessionUser.email } : {}),
                    ...(sessionUser.avatarUrl ? { avatarSrc: sessionUser.avatarUrl } : {}),
                  }
                : null
            }
            brand={<BrandCoreLogo variant="horizontal" size="sm" decorative />}
            sections={navSections}
            trailingSlot={
              <button
                type="button"
                aria-pressed={theme === "light"}
                aria-label={theme === "dark" ? "Cambiar a modo claro Alabastro" : "Cambiar a modo oscuro OLED"}
                onClick={toggleTheme}
                className="ev-btn inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:size-10"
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

          <div className="mx-auto flex w-full max-w-[82rem] flex-1 flex-col gap-10 px-4 pt-5 pb-10 sm:px-6 sm:pt-6 lg:px-8">
            <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 outline-none">
              <Outlet />
            </main>

            <SiteFooter
              showPoweredBy
              columns={FOOTER_COLUMNS}
              promoterCta={{
                prefix: "¿Organizas shows en México?",
                label: "Abre Promoter Studio",
                href: STUDIO_URL,
              }}
              copyright="© 2026 eventos.now · Cobro directo no custodio · México"
            />
          </div>
        </div>

        {mounted ? (
          <Suspense fallback={null}>
            <LazyStorefrontToaster />
          </Suspense>
        ) : null}

        <Scripts />
      </body>
    </html>
  );
}
