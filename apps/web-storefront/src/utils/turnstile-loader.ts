/**
 * Cargador singleton bajo demanda y hook unificado de Cloudflare Turnstile (`render=explicit`).
 * - Resuelve el sitekey desde `VITE_TURNSTILE_SITE_KEY` o desde `GET /_public/config.json`
 *   (inyectado por el Worker en runtime: `PUBLIC_TURNSTILE_SITE_KEY` o llave oficial de pruebas
 *   `1x00000000000000000000AA` exclusivamente cuando `ENVIRONMENT === "development"`).
 * - Si `window.turnstile` ya existe (precargado o mockeado en pruebas E2E), resuelve de inmediato.
 * - Limpia widgets explícitamente en `useEffect` (`remove(widgetId)`) para cero fugas de memoria.
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export interface TurnstileRenderOptions {
  readonly sitekey: string;
  readonly action: string;
  readonly theme?: "dark" | "light" | "auto";
  readonly callback: (token: string) => void;
  readonly "expired-callback"?: () => void;
  readonly "error-callback"?: () => void;
}

export interface TurnstileApi {
  readonly render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  readonly reset: (widgetId?: string) => void;
  readonly remove?: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export type TurnstileWidgetStatus =
  | "idle"
  | "unconfigured"
  | "loading"
  | "ready"
  | "verified"
  | "error";

const TURNSTILE_SCRIPT_ID = "ev-cf-turnstile-api";
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TURNSTILE_LOAD_TIMEOUT_MS = 5_000;

let pendingLoad: Promise<TurnstileApi | null> | null = null;
let pendingSiteKey: Promise<string | null> | null = null;

export function readWindowTurnstile(): TurnstileApi | null {
  if (typeof window === "undefined") return null;
  const raw: unknown = Reflect.get(window, "turnstile");
  if (!raw || typeof raw !== "object") return null;
  const renderFn: unknown = Reflect.get(raw, "render");
  const resetFn: unknown = Reflect.get(raw, "reset");
  const removeFn: unknown = Reflect.get(raw, "remove");
  if (typeof renderFn !== "function" || typeof resetFn !== "function") {
    return null;
  }
  return {
    render: (container: HTMLElement, options: TurnstileRenderOptions) =>
      String(renderFn.call(raw, container, options)),
    reset: (widgetId?: string) => void resetFn.call(raw, widgetId),
    ...(typeof removeFn === "function"
      ? { remove: (widgetId?: string) => void removeFn.call(raw, widgetId) }
      : {}),
  };
}

function detectTurnstileTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export function resolveTurnstileSiteKeyAsync(): Promise<string | null> {
  const buildTimeRaw: unknown = import.meta.env.VITE_TURNSTILE_SITE_KEY;
  if (typeof buildTimeRaw === "string" && buildTimeRaw.trim().length > 0) {
    return Promise.resolve(buildTimeRaw.trim());
  }
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  if (pendingSiteKey) {
    return pendingSiteKey;
  }

  pendingSiteKey = fetch("/_public/config.json", {
    method: "GET",
    headers: { Accept: "application/json" },
  })
    .then(async (res) => {
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const data: unknown = await res.json().catch(() => null);
      if (!data || typeof data !== "object" || Array.isArray(data)) return null;
      const keyVal: unknown = Reflect.get(data, "turnstileSiteKey");
      if (typeof keyVal === "string" && keyVal.trim().length > 0) {
        return keyVal.trim();
      }
      return null;
    })
    .catch(() => {
      pendingSiteKey = null;
      return null;
    });

  return pendingSiteKey;
}

export function loadTurnstileScript(): Promise<TurnstileApi | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  const existingApi = readWindowTurnstile();
  if (existingApi) {
    return Promise.resolve(existingApi);
  }
  if (pendingLoad) {
    return pendingLoad;
  }

  pendingLoad = new Promise<TurnstileApi | null>((resolve) => {
    let settled = false;
    const finish = (api: TurnstileApi | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      if (!api) {
        pendingLoad = null;
      }
      resolve(api);
    };

    const timeoutId = window.setTimeout(() => {
      finish(readWindowTurnstile());
    }, TURNSTILE_LOAD_TIMEOUT_MS);

    const existing = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      const apiNow = readWindowTurnstile();
      if (apiNow) {
        finish(apiNow);
        return;
      }
      existing.addEventListener("load", () => finish(readWindowTurnstile()), { once: true });
      existing.addEventListener("error", () => finish(null), { once: true });
      return;
    }

    const script = document.createElement("script");
    script.id = TURNSTILE_SCRIPT_ID;
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener("load", () => finish(readWindowTurnstile()), { once: true });
    script.addEventListener("error", () => finish(null), { once: true });
    document.head.appendChild(script);
  });

  return pendingLoad;
}

export interface UseTurnstileWidgetOptions {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly action: string;
  readonly enabled: boolean;
}

export interface UseTurnstileWidgetResult {
  readonly token: string;
  readonly status: TurnstileWidgetStatus;
  readonly siteKey: string | null;
  readonly reset: () => void;
  readonly retry: () => void;
}

export function useTurnstileWidget({
  containerRef,
  action,
  enabled,
}: UseTurnstileWidgetOptions): UseTurnstileWidgetResult {
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<TurnstileWidgetStatus>("idle");
  const [retryNonce, setRetryNonce] = useState(0);
  const widgetIdRef = useRef<string | undefined>(undefined);

  const reset = useCallback(() => {
    const wid = widgetIdRef.current;
    if (wid !== undefined) {
      readWindowTurnstile()?.reset(wid);
      setStatus("ready");
    }
    setToken("");
  }, []);

  const retry = useCallback(() => {
    pendingLoad = null;
    setToken("");
    setRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setToken("");
      setStatus("idle");
      return;
    }

    let cancelled = false;
    let mountedWidgetId: string | undefined;

    setStatus("loading");
    setToken("");

    void (async () => {
      const resolvedKey = await resolveTurnstileSiteKeyAsync();
      if (cancelled) return;
      setSiteKey(resolvedKey);

      if (!resolvedKey) {
        setStatus("unconfigured");
        return;
      }

      const api = readWindowTurnstile() ?? (await loadTurnstileScript());
      if (cancelled) return;

      const container = containerRef.current;
      if (!api || !container) {
        setStatus("error");
        return;
      }

      try {
        container.textContent = "";
        const wid = api.render(container, {
          sitekey: resolvedKey,
          action,
          theme: detectTurnstileTheme(),
          callback: (nextToken: string) => {
            if (cancelled) return;
            setToken(nextToken);
            setStatus("verified");
          },
          "expired-callback": () => {
            if (cancelled) return;
            setToken("");
            setStatus("ready");
          },
          "error-callback": () => {
            if (cancelled) return;
            setToken("");
            setStatus("error");
          },
        });
        mountedWidgetId = wid;
        widgetIdRef.current = wid;
        setStatus((prev) => (prev === "verified" ? prev : "ready"));
      } catch {
        setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      if (mountedWidgetId !== undefined) {
        readWindowTurnstile()?.remove?.(mountedWidgetId);
        if (widgetIdRef.current === mountedWidgetId) {
          widgetIdRef.current = undefined;
        }
      }
      setToken("");
    };
  }, [action, containerRef, enabled, retryNonce]);

  return { token, status, siteKey, reset, retry };
}
