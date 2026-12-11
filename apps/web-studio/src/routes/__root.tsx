import {
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRoute,
  useRouterState,
} from "@tanstack/react-router";
import { BrandLogo, Toaster } from "@eventos/ui";
import { useCallback, useEffect, useState } from "react";
import appCss from "../styles/app.css?url";
import { resolveStorefrontBaseUrl } from "../utils/external-urls";

interface StudioSessionUser {
  readonly id: string;
  readonly fullName: string;
  readonly email: string | null;
}

function parseStudioSessionUser(payload: unknown): StudioSessionUser | null {
  if (!payload || typeof payload !== "object") return null;
  if (Reflect.get(payload, "authenticated") !== true) return null;
  const user: unknown = Reflect.get(payload, "user");
  if (!user || typeof user !== "object") return null;
  const id: unknown = Reflect.get(user, "id");
  const fullName: unknown = Reflect.get(user, "fullName");
  const email: unknown = Reflect.get(user, "email");
  if (typeof id !== "string" || typeof fullName !== "string") return null;
  return {
    id,
    fullName,
    email: typeof email === "string" ? email : null,
  };
}

// Canonical El Timbre Mark v2.2.0 favicon — centro hueco limpio (cero caja verde interior) + punto .now
const FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%23070708'/%3E%3Cpath fill-rule='evenodd' fill='%23FFFFFF' d='M16 14h32a6 6 0 0 1 6 6v6a6 6 0 0 0 0 12v6a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6v-6a6 6 0 0 0 0-12v-6a6 6 0 0 1 6-6Zm4 8a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2V24a2 2 0 0 0-2-2H20Z'/%3E%3Crect x='47' y='45' width='7' height='7' rx='1.6' fill='%2300C853'/%3E%3C/svg%3E";

const STOREFRONT_BASE_URL = resolveStorefrontBaseUrl();
const STOREFRONT_HOME_URL = `${STOREFRONT_BASE_URL}/`;
const STUDIO_THEME_STORAGE_KEY = "ev_theme";
const STUDIO_THEME_INIT_SCRIPT =
  "(function(){try{var t=localStorage.getItem('ev_theme');if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t);}}catch(e){}})();";

const NAV_PILL_ACTIVE =
  "inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full border border-transparent bg-[var(--ev-primary)] px-3.5 text-xs font-semibold text-[var(--ev-on-primary)] no-underline sm:min-h-10";
const NAV_PILL_INACTIVE =
  "inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10";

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
      { title: "eventos.now Studio — Panel Operativo" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: FAVICON_DATA_URI },
    ],
    scripts: [{ children: STUDIO_THEME_INIT_SCRIPT }],
  }),
  component: StudioRootLayout,
});

function StudioRootLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [sessionUser, setSessionUser] = useState<StudioSessionUser | null>(null);
  const [sessionStatus, setSessionStatus] = useState<"loading" | "authenticated" | "anonymous">(
    "loading",
  );
  const [loginReturnHref, setLoginReturnHref] = useState(`${STOREFRONT_BASE_URL}/login`);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STUDIO_THEME_STORAGE_KEY);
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
        window.localStorage.setItem(STUDIO_THEME_STORAGE_KEY, next);
      } catch {
        // noop
      }
      const meta =
        document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])') ??
        document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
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
        setSessionStatus("anonymous");
        return;
      }
      const payload: unknown = await res.json().catch(() => null);
      const user = parseStudioSessionUser(payload);
      setSessionUser(user);
      setSessionStatus(user ? "authenticated" : "anonymous");
    } catch {
      setSessionStatus("anonymous");
    }
  }, []);

  useEffect(() => {
    setLoginReturnHref(
      `${STOREFRONT_BASE_URL}/login?returnTo=${encodeURIComponent(window.location.href)}`,
    );
    const controller = new AbortController();
    void refreshSession(controller.signal);
    return () => controller.abort();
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
        setSessionStatus("anonymous");
      });
  }, []);

  const isEventsTabActive =
    pathname === "/events" ||
    (pathname.startsWith("/events/") && !pathname.startsWith("/events/flyer-copilot"));

  return (
    <html lang="es-MX" data-theme={theme} data-motion="studio" suppressHydrationWarning>
      <head>
        <HeadContent />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#000000" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#FBF9FC" />
      </head>
      <body>
        <a href="#studio-main" className="ev-skip-link">
          Saltar al contenido principal
        </a>

        <div className="mx-auto flex min-h-[100svh] max-w-6xl flex-col gap-6 px-4 py-4 sm:px-6 sm:py-5">
          <header className="flex flex-col gap-3 border-b border-[var(--ev-outline-variant)] pb-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center justify-between gap-3">
              <Link
                to="/"
                aria-label="Inicio de Promoter Studio"
                className="inline-flex min-h-11 shrink-0 items-center text-[var(--ev-on-bg)] no-underline sm:min-h-10"
              >
                <BrandLogo variant="studio" size="sm" decorative />
              </Link>

              <div className="flex items-center gap-2 lg:hidden">
                <button
                  type="button"
                  data-testid="studio-theme-toggle-mobile"
                  aria-pressed={theme === "light"}
                  aria-label={
                    theme === "dark" ? "Cambiar a modo claro Alabastro" : "Cambiar a modo oscuro OLED"
                  }
                  onClick={toggleTheme}
                  className="ev-btn inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)]"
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
              </div>
            </div>

            <nav
              aria-label="Navegación principal de Studio"
              className="ev-scroll-rail max-w-full flex-nowrap items-center gap-2 py-0.5 sm:flex-wrap sm:overflow-visible"
            >
              <Link
                to="/"
                activeOptions={{ exact: true }}
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                Dashboard
              </Link>
              <Link
                to="/events"
                activeOptions={{ exact: true }}
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{
                  className: isEventsTabActive ? NAV_PILL_ACTIVE : NAV_PILL_INACTIVE,
                  ...(isEventsTabActive ? { "aria-current": "page" as const } : {}),
                }}
              >
                Eventos
              </Link>
              <Link
                to="/crm"
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                CRM
              </Link>
              <Link
                to="/box-office"
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                Taquilla
              </Link>
              <Link
                to="/events/flyer-copilot"
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                Copiloto IA
              </Link>
              <Link
                to="/onboarding"
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                Onboarding
              </Link>
              <Link
                to="/domains"
                activeProps={{ className: NAV_PILL_ACTIVE }}
                inactiveProps={{ className: NAV_PILL_INACTIVE }}
              >
                Dominios
              </Link>
              <a
                href={STOREFRONT_HOME_URL}
                className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--ev-outline)] px-4 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface)] sm:min-h-10"
              >
                Ver Storefront Público
              </a>
              <button
                type="button"
                data-testid="studio-theme-toggle"
                aria-pressed={theme === "light"}
                aria-label={
                  theme === "dark" ? "Cambiar a modo claro Alabastro" : "Cambiar a modo oscuro OLED"
                }
                onClick={toggleTheme}
                className="ev-btn hidden size-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] lg:inline-flex"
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
              {sessionStatus === "authenticated" && sessionUser ? (
                <div className="inline-flex shrink-0 items-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] py-1 pr-1.5 pl-3 text-xs">
                  <span
                    data-testid="studio-session-user"
                    className="max-w-[9rem] truncate font-semibold text-[var(--ev-on-bg)]"
                  >
                    {sessionUser.fullName}
                  </span>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="inline-flex min-h-11 cursor-pointer items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 text-xs font-medium text-[var(--ev-secondary)] hover:text-[var(--ev-on-bg)] sm:min-h-8 sm:px-2.5"
                  >
                    Salir
                  </button>
                </div>
              ) : (
                <a
                  href={loginReturnHref}
                  data-testid="studio-login-cta"
                  className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-3.5 text-xs font-semibold text-[var(--ev-success)] no-underline hover:opacity-90 sm:min-h-10"
                >
                  Iniciar sesión
                </a>
              )}
            </nav>
          </header>

          <main id="studio-main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
            <Outlet />
          </main>
        </div>
        <Toaster label="Notificaciones de Promoter Studio" />
        <Scripts />
      </body>
    </html>
  );
}
