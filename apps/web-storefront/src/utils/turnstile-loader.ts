/**
 * Cargador singleton bajo demanda del script oficial de Cloudflare Turnstile (`render=explicit`).
 * - Si `window.turnstile` ya existe (ej. precargado o simulado en pruebas E2E), resuelve de inmediato.
 * - Solo inyecta `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit">`
 *   cuando existe `VITE_TURNSTILE_SITE_KEY` activo en cliente.
 */

interface TurnstileRenderOptions {
  sitekey: string;
  action: string;
  theme?: "dark" | "light" | "auto";
  callback: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove?: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_SCRIPT_ID = "ev-cf-turnstile-api";
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let pendingLoad: Promise<TurnstileApi | null> | null = null;

export function loadTurnstileScript(): Promise<TurnstileApi | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (pendingLoad) {
    return pendingLoad;
  }

  pendingLoad = new Promise<TurnstileApi | null>((resolve) => {
    const existing = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (window.turnstile) {
        resolve(window.turnstile);
        return;
      }
      existing.addEventListener("load", () => resolve(window.turnstile ?? null), { once: true });
      existing.addEventListener("error", () => {
        pendingLoad = null;
        resolve(null);
      }, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.id = TURNSTILE_SCRIPT_ID;
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener("load", () => resolve(window.turnstile ?? null), { once: true });
    script.addEventListener("error", () => {
      pendingLoad = null;
      resolve(null);
    }, { once: true });
    document.head.appendChild(script);
  });

  return pendingLoad;
}
