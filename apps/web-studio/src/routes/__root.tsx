import { HeadContent, Link, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { BrandLogo } from "@eventos/ui";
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
  const [sessionUser, setSessionUser] = useState<StudioSessionUser | null>(null);
  const [sessionStatus, setSessionStatus] = useState<"loading" | "authenticated" | "anonymous">(
    "loading",
  );
  const [loginReturnHref, setLoginReturnHref] = useState(`${STOREFRONT_BASE_URL}/login`);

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
                href={STOREFRONT_HOME_URL}
                className="inline-flex min-h-10 items-center rounded-full border border-[var(--ev-outline)] px-4 text-xs font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface)]"
              >
                Ver Storefront Público
              </a>
              {sessionStatus === "authenticated" && sessionUser ? (
                <div className="inline-flex items-center gap-2 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] py-1 pr-1.5 pl-3 text-xs">
                  <span
                    data-testid="studio-session-user"
                    className="max-w-[9rem] truncate font-semibold text-[var(--ev-on-bg)]"
                  >
                    {sessionUser.fullName}
                  </span>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="inline-flex min-h-8 cursor-pointer items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-2.5 text-xs font-medium text-[var(--ev-secondary)] hover:text-[var(--ev-on-bg)]"
                  >
                    Salir
                  </button>
                </div>
              ) : (
                <a
                  href={loginReturnHref}
                  data-testid="studio-login-cta"
                  className="inline-flex min-h-10 items-center rounded-full border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-3.5 text-xs font-semibold text-[var(--ev-success)] no-underline hover:opacity-90"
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
        <Scripts />
      </body>
    </html>
  );
}
