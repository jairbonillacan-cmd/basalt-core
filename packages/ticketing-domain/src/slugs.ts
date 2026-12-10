/**
 * Validación y normalización estricta de slugs públicos (RF-01 / ADR-008).
 * Evita colisiones con rutas del sistema, ciudades, categorías y slugs corruptos.
 */

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // Rutas de sistema / aplicación
  "api",
  "auth",
  "login",
  "logout",
  "signup",
  "register",
  "studio",
  "admin",
  "staff",
  "staff-app",
  "tickets",
  "fees",
  "promoters",
  "cashless",
  "presskit",
  "terms",
  "privacy",
  "refunds",
  "help",
  "past-shows",
  "search",
  "checkout",
  "orders",
  "webhooks",
  "health",
  "status",
  "sitemaps",
  "sitemap",
  "robots",
  "well-known",
  "static",
  "assets",
  "media",
  "cdn-cgi",
  "www",
  "app",
  "dashboard",
  "onboarding",
  "settings",
  "billing",
  "finance",
  "crm",
  // Prefijos cortos de namespace
  "e",
  "o",
  "r",
  // Taxonomía SEO (ciudades, categorías y ventanas de fecha)
  "cdmx",
  "ciudad-de-mexico",
  "guadalajara",
  "monterrey",
  "queretaro",
  "puebla",
  "tulum",
  "cancun",
  "merida",
  "playa-del-carmen",
  "oaxaca",
  "tijuana",
  "musica",
  "comedia",
  "networking",
  "teatro",
  "congresos",
  "festivales",
  "experiencias",
  "hoy",
  "esta-semana",
  "proxima-semana",
  "este-mes",
]);

export type SlugValidationError = "too_short" | "too_long" | "invalid_chars" | "reserved";

export type SlugValidationResult =
  | { readonly ok: true; readonly slug: string }
  | { readonly ok: false; readonly reason: SlugValidationError };

export interface ValidateSlugOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
}

export function normalizeSlug(raw: string, maxLength = 80): string {
  const ascii = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii.slice(0, maxLength).replace(/-+$/g, "");
}

export function validateSlug(
  slug: string,
  options: ValidateSlugOptions = {},
): SlugValidationResult {
  const minLength = options.minLength ?? 3;
  const maxLength = options.maxLength ?? 80;

  if (slug.length < minLength) {
    return { ok: false, reason: "too_short" };
  }
  if (slug.length > maxLength) {
    return { ok: false, reason: "too_long" };
  }
  if (!SLUG_REGEX.test(slug)) {
    return { ok: false, reason: "invalid_chars" };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { ok: false, reason: "reserved" };
  }
  return { ok: true, slug };
}
