/**
 * F2-007 (🟡 Tier Amarillo — Dominios Personalizados Tier 3: Cloudflare for SaaS)
 * Middleware Edge de Host Routing para `apps/web-storefront` (`custom.eventos.now`).
 *
 * Cumple RF-01, RF-08, ADR-008, ADR-010 y Modern Web Guidance (`validate-origins`, `security`):
 * - Parseo y validación estricta de `Host` header (rechaza múltiples `Host`, CRLF, caracteres de
 *   control, credenciales `@`, puertos inesperados salvo `localhost` dev, punycode y hostnames
 *   malformados -> `400 INVALID_HOST_HEADER`).
 * - Aislamiento multi-tenant estricto en dominios personalizados Tier 3 activos:
 *   - `/` -> reescribe internamente a `/o/{orgSlug}` con `canonicalOrigin`, `cacheTags` y `showPoweredBy: true`.
 *   - `/e/{eventSlug}` -> permitido solo si el evento pertenece a `orgSlug` (cross-org -> `404`).
 *   - `/o/{otherOrgSlug}` -> bloqueado `404` si `otherOrgSlug !== orgSlug` (anti-enumeración).
 *   - `/r/{code}` -> permitido solo si pertenece a `orgSlug`, preservando cookie `ev_rp` host-only.
 *   - `/robots.txt` y `/sitemap.xml` -> acotados estrictamente a `canonicalOrigin` y eventos del tenant.
 *   - Host desconocido o no activo -> fail-closed `404` (cero open redirect, cero feed global).
 * - Allowlist dinámica de Turnstile (`isAllowedTurnstileHostnameForStorefront`) e invariante de marca
 *   `Powered by eventos.now` (`enforceCustomHostPoweredBy`).
 */

import { STOREFRONT_EVENTS } from "../data/catalog";
import { resolveStorefrontEventDetail } from "../features/event-detail/event-pricing";
import {
  RP_ATTRIBUTION_MAX_AGE_SECONDS,
  RP_COOKIE_NAME,
  resolveRpShortLink,
} from "../features/org-profile/org-data";

export const PLATFORM_CANONICAL_HOSTS: ReadonlySet<string> = new Set([
  "eventos.now",
  "www.eventos.now",
]);

const STAGING_PLATFORM_HOSTS: ReadonlySet<string> = new Set([
  "staging.eventos.now",
]);

const PLATFORM_TURNSTILE_HOSTS: ReadonlySet<string> = new Set([
  "eventos.now",
  "www.eventos.now",
  "studio.eventos.now",
]);

const DEV_LOCAL_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
]);

const FORBIDDEN_CUSTOM_TLDS: ReadonlySet<string> = new Set([
  "local",
  "localhost",
  "internal",
  "arpa",
  "localdomain",
  "lan",
  "intranet",
  "invalid",
  "corp",
  "home",
]);

const PLATFORM_UTILITY_ROUTES: ReadonlySet<string> = new Set([
  "/fees",
  "/login",
  "/tickets",
]);

const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STRICT_ASCII_TLD_RE = /^[a-z]{2,63}$/;
const PORT_DIGITS_RE = /^[1-9][0-9]{0,4}$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_RP_CODE_RE = /^[a-z0-9_-]{3,32}$/;

export type CustomHostStatus = "pending_dns" | "pending_ssl" | "active" | "suspended" | "revoked";
export type CustomHostSslStatus = "pending" | "active" | "failed";

export interface CustomHostRecord {
  readonly hostname: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly status: CustomHostStatus;
  readonly sslStatus: CustomHostSslStatus;
  readonly trustTier: 1 | 2 | 3;
}

export interface CustomHostRegistry {
  lookupActiveHost(hostname: string): CustomHostRecord | null;
  listActiveHostnames(): readonly string[];
  isEventOwnedByOrg(eventSlug: string, orgSlug: string): boolean;
  isRpOwnedByOrg(rpCode: string, orgSlug: string): boolean;
  listEventSlugsByOrg(orgSlug: string): readonly string[];
}

export interface MutableCustomHostRegistry extends CustomHostRegistry {
  upsertHost(record: CustomHostRecord): void;
  removeHost(hostname: string): boolean;
}

export interface CreateCustomHostRegistryOptions {
  readonly records?: readonly CustomHostRecord[] | undefined;
  readonly eventOrgMap?: Readonly<Record<string, string>> | undefined;
  readonly rpOrgMap?: Readonly<Record<string, string>> | undefined;
  readonly includeCatalogFallback?: boolean | undefined;
}

export interface HostParseOptions {
  readonly environment?: string | undefined;
  readonly protocol?: "http:" | "https:" | undefined;
}

export interface HostRequestLike {
  readonly url: string;
  readonly headers: {
    get(name: string): string | null;
    has?(name: string): boolean;
  };
}

export type ParsedRequestHostResult =
  | {
      readonly ok: true;
      readonly hostname: string;
      readonly port: number | null;
      readonly isLocalDevHost: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400;
      readonly code: "INVALID_HOST_HEADER";
      readonly reason: string;
      readonly message: string;
    };

export type CustomHostRouteResolution =
  | {
      readonly kind: "platform";
      readonly hostname: string;
    }
  | {
      readonly kind: "invalid_host";
      readonly status: 400;
      readonly code: "INVALID_HOST_HEADER";
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "unknown_host";
      readonly status: 404;
      readonly code: "CUSTOM_HOST_NOT_FOUND";
      readonly hostname: string;
    }
  | {
      readonly kind: "custom_host_rewrite";
      readonly status: 200;
      readonly hostname: string;
      readonly organizationId: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly originalPathname: string;
      readonly rewrittenPathname: string;
      readonly rewrittenUrl: string;
      readonly cacheTags: readonly string[];
      readonly showPoweredBy: true;
    }
  | {
      readonly kind: "custom_host_rp";
      readonly status: 200;
      readonly hostname: string;
      readonly organizationId: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly originalPathname: string;
      readonly rewrittenPathname: string;
      readonly rpCode: string;
      readonly cookieName: typeof RP_COOKIE_NAME;
      readonly cookieMaxAgeSeconds: typeof RP_ATTRIBUTION_MAX_AGE_SECONDS;
      readonly preserveHostCookie: true;
      readonly cachePolicy: "private";
      readonly showPoweredBy: true;
    }
  | {
      readonly kind: "custom_host_platform_route";
      readonly status: 200;
      readonly hostname: string;
      readonly organizationId: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly pathname: "/fees" | "/login" | "/tickets";
      readonly cachePolicy: "public" | "private";
      readonly cacheTags: readonly string[];
      readonly showPoweredBy: true;
    }
  | {
      readonly kind: "custom_host_static";
      readonly status: 200;
      readonly hostname: string;
      readonly organizationId: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly pathname: string;
    }
  | {
      readonly kind: "custom_host_seo";
      readonly status: 200;
      readonly hostname: string;
      readonly organizationId: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly pathname: "/robots.txt" | "/sitemap.xml" | "/sitemap-index.xml";
      readonly contentType: string;
      readonly body: string;
      readonly cacheTags: readonly string[];
      readonly showPoweredBy: true;
    }
  | {
      readonly kind: "not_found";
      readonly status: 404;
      readonly code:
        | "CROSS_ORG_EVENT_FORBIDDEN"
        | "CROSS_ORG_PROFILE_FORBIDDEN"
        | "CROSS_ORG_RP_FORBIDDEN"
        | "CUSTOM_HOST_ROUTE_NOT_FOUND"
        | "INVALID_CUSTOM_HOST_PATH";
      readonly hostname: string;
      readonly orgSlug: string;
      readonly canonicalOrigin: string;
      readonly showPoweredBy: true;
    };

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isLocalDevAllowed(environment: string | undefined): boolean {
  const env = (environment ?? "production").trim().toLowerCase();
  return env === "development" || env === "test";
}

function isValidRfc1123PublicHostname(hostname: string): boolean {
  if (
    hostname.length < 4 ||
    hostname.length > MAX_HOSTNAME_LENGTH ||
    hostname.startsWith(".") ||
    hostname.endsWith(".")
  ) {
    return false;
  }

  const labels = hostname.split(".");
  if (labels.length < 2) return false;

  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_LABEL_LENGTH) return false;
    if (label.startsWith("xn--")) return false;
    if (!RFC1123_LABEL_RE.test(label)) return false;
  }

  const tld = labels[labels.length - 1] ?? "";
  if (!STRICT_ASCII_TLD_RE.test(tld)) return false;
  if (FORBIDDEN_CUSTOM_TLDS.has(tld)) return false;
  return true;
}

function isStrictCustomTenantHostname(hostname: string): boolean {
  if (hostname === "eventos.now" || hostname.endsWith(".eventos.now")) {
    return false;
  }
  if (DEV_LOCAL_HOSTS.has(hostname) || hostname.endsWith(".localhost")) {
    return false;
  }
  return isValidRfc1123PublicHostname(hostname);
}

/**
 * Parsea y valida estrictamente el valor crudo de un header `Host`.
 * Rechaza múltiples `Host` (comas), CRLF/caracteres de control, espacios, credenciales `@`,
 * rutas `/`, wildcards `*`, punycode y puertos inesperados salvo `localhost`/`127.0.0.1` en dev.
 */
export function parseAndNormalizeHostValue(
  rawHost: string | null | undefined,
  options: HostParseOptions = {},
): ParsedRequestHostResult {
  const invalid = (reason: string, message: string): ParsedRequestHostResult => ({
    ok: false,
    status: 400,
    code: "INVALID_HOST_HEADER",
    reason,
    message,
  });

  if (typeof rawHost !== "string" || rawHost.length === 0) {
    return invalid("missing_host", "Cabecera Host ausente o vacía.");
  }

  if (hasControlChars(rawHost)) {
    return invalid("control_chars", "La cabecera Host contiene caracteres de control o CRLF.");
  }

  if (/\s/.test(rawHost)) {
    return invalid("whitespace", "La cabecera Host no puede contener espacios en blanco.");
  }

  if (rawHost.includes(",")) {
    return invalid("multiple_hosts", "Múltiples cabeceras Host no están permitidas.");
  }

  if (
    rawHost.includes("@") ||
    rawHost.includes("/") ||
    rawHost.includes("\\") ||
    rawHost.includes("?") ||
    rawHost.includes("#") ||
    rawHost.includes("*") ||
    rawHost.includes("_") ||
    rawHost.includes("[") ||
    rawHost.includes("]")
  ) {
    return invalid("forbidden_chars", "La cabecera Host contiene caracteres prohibidos.");
  }

  const lower = rawHost.toLowerCase();
  const colonIndex = lower.indexOf(":");
  if (colonIndex !== -1 && lower.indexOf(":", colonIndex + 1) !== -1) {
    return invalid("multiple_colons", "Formato Host:port inválido o IPv6 no admitido.");
  }

  let hostPart = lower;
  let port: number | null = null;

  if (colonIndex !== -1) {
    hostPart = lower.slice(0, colonIndex);
    const portPart = lower.slice(colonIndex + 1);
    if (!PORT_DIGITS_RE.test(portPart)) {
      return invalid("invalid_port", "El puerto en la cabecera Host es inválido.");
    }
    const parsedPort = Number.parseInt(portPart, 10);
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return invalid("port_out_of_range", "El puerto en la cabecera Host está fuera de rango.");
    }
    port = parsedPort;
  }

  if (hostPart.length === 0 || hostPart.startsWith(".") || hostPart.endsWith("..")) {
    return invalid("malformed_hostname", "El hostname en la cabecera Host está malformado.");
  }

  // Normalizar un único punto final FQDN
  const normalizedHost = hostPart.endsWith(".") ? hostPart.slice(0, -1) : hostPart;

  if (DEV_LOCAL_HOSTS.has(normalizedHost)) {
    const devAllowed = isLocalDevAllowed(options.environment);
    if (!devAllowed && port !== null) {
      return invalid("unexpected_port", "Puerto no permitido fuera de entorno local.");
    }
    return {
      ok: true,
      hostname: normalizedHost,
      port,
      isLocalDevHost: true,
    };
  }

  // Para cualquier host distinto de localhost/127.0.0.1: solo sin puerto o :443 en HTTPS
  if (port !== null) {
    const isStandardHttpsPort = port === 443 && options.protocol === "https:";
    if (!isStandardHttpsPort) {
      return invalid(
        "unexpected_port",
        "No se permiten puertos inesperados en la cabecera Host.",
      );
    }
  }

  if (!isValidRfc1123PublicHostname(normalizedHost)) {
    return invalid("invalid_hostname", "El hostname de la cabecera Host incumple RFC 1123.");
  }

  return {
    ok: true,
    hostname: normalizedHost,
    port,
    isLocalDevHost: false,
  };
}

/**
 * Extrae y valida estrictamente el `Host` header de una solicitud Edge.
 */
export function parseAndNormalizeRequestHost(
  request: HostRequestLike,
  options: HostParseOptions = {},
): ParsedRequestHostResult {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_HOST_HEADER",
      reason: "invalid_request_url",
      message: "La URL de la solicitud es inválida.",
    };
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_HOST_HEADER",
      reason: "unsupported_protocol",
      message: "Solo se admiten solicitudes HTTP/HTTPS.",
    };
  }

  const headerHost = request.headers.get("host");
  const hasExplicitHostHeader =
    typeof request.headers.has === "function"
      ? request.headers.has("host")
      : headerHost !== null;

  const rawHost = hasExplicitHostHeader ? headerHost : parsedUrl.host;
  return parseAndNormalizeHostValue(rawHost, {
    ...options,
    protocol: parsedUrl.protocol,
  });
}

function isActiveTier3CustomHost(record: CustomHostRecord | null | undefined): record is CustomHostRecord {
  return Boolean(
    record &&
      record.status === "active" &&
      record.sslStatus === "active" &&
      record.trustTier === 3 &&
      SAFE_SLUG_RE.test(record.orgSlug) &&
      isStrictCustomTenantHostname(record.hostname),
  );
}

/**
 * Crea un registro en memoria de dominios personalizados para Edge routing y validación Turnstile.
 * Por defecto integra el catálogo de eventos y enlaces RP del storefront como fuente de pertenencia.
 */
export function createCustomHostRegistry(
  options: CreateCustomHostRegistryOptions = {},
): MutableCustomHostRegistry {
  const byHostname = new Map<string, CustomHostRecord>();
  const customEventOrg = new Map<string, string>();
  const customRpOrg = new Map<string, string>();
  const includeCatalogFallback = options.includeCatalogFallback ?? true;

  const upsertHost = (record: CustomHostRecord): void => {
    const normalizedHost = record.hostname.trim().toLowerCase().replace(/\.$/, "");
    const normalizedSlug = record.orgSlug.trim().toLowerCase();
    byHostname.set(normalizedHost, {
      ...record,
      hostname: normalizedHost,
      orgSlug: normalizedSlug,
    });
  };

  for (const record of options.records ?? []) {
    upsertHost(record);
  }

  if (options.eventOrgMap) {
    for (const [slug, orgSlug] of Object.entries(options.eventOrgMap)) {
      customEventOrg.set(slug.trim().toLowerCase(), orgSlug.trim().toLowerCase());
    }
  }

  if (options.rpOrgMap) {
    for (const [code, orgSlug] of Object.entries(options.rpOrgMap)) {
      customRpOrg.set(code.trim().toLowerCase(), orgSlug.trim().toLowerCase());
    }
  }

  return {
    upsertHost,

    removeHost(hostname: string): boolean {
      return byHostname.delete(hostname.trim().toLowerCase().replace(/\.$/, ""));
    },

    lookupActiveHost(hostname: string): CustomHostRecord | null {
      const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
      const rec = byHostname.get(normalized);
      if (!isActiveTier3CustomHost(rec)) {
        return null;
      }
      return rec;
    },

    listActiveHostnames(): readonly string[] {
      const active: string[] = [];
      for (const rec of byHostname.values()) {
        if (isActiveTier3CustomHost(rec)) {
          active.push(rec.hostname);
        }
      }
      return active.sort();
    },

    isEventOwnedByOrg(eventSlug: string, orgSlug: string): boolean {
      const slug = eventSlug.trim().toLowerCase();
      const targetOrg = orgSlug.trim().toLowerCase();
      if (!SAFE_SLUG_RE.test(slug) || !SAFE_SLUG_RE.test(targetOrg)) {
        return false;
      }

      const explicitOwner = customEventOrg.get(slug);
      if (explicitOwner !== undefined) {
        return explicitOwner === targetOrg;
      }

      if (!includeCatalogFallback) {
        return false;
      }

      const detail = resolveStorefrontEventDetail(slug);
      return detail !== null && detail.event.organizer.slug === targetOrg;
    },

    isRpOwnedByOrg(rpCode: string, orgSlug: string): boolean {
      const code = rpCode.trim().toLowerCase();
      const targetOrg = orgSlug.trim().toLowerCase();
      if (!SAFE_RP_CODE_RE.test(code) || !SAFE_SLUG_RE.test(targetOrg)) {
        return false;
      }

      const explicitOwner = customRpOrg.get(code);
      if (explicitOwner !== undefined) {
        return explicitOwner === targetOrg;
      }

      if (!includeCatalogFallback) {
        return false;
      }

      const rp = resolveRpShortLink(code);
      return rp !== null && rp.orgSlug === targetOrg;
    },

    listEventSlugsByOrg(orgSlug: string): readonly string[] {
      const targetOrg = orgSlug.trim().toLowerCase();
      const slugs = new Set<string>();

      for (const [slug, owner] of customEventOrg.entries()) {
        if (owner === targetOrg && SAFE_SLUG_RE.test(slug)) {
          slugs.add(slug);
        }
      }

      if (includeCatalogFallback) {
        for (const ev of STOREFRONT_EVENTS) {
          if (ev.organizer.slug === targetOrg && ev.window !== "pasado") {
            slugs.add(ev.slug);
          }
        }
      }

      return Array.from(slugs).sort();
    },
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isStaticAssetPathname(pathname: string): boolean {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/posters/") ||
    pathname.startsWith("/cdn-cgi/") ||
    pathname === "/favicon.ico"
  );
}

function extractRawUrlPath(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf("://");
  const startSearch = schemeEnd === -1 ? 0 : schemeEnd + 3;
  const pathStart = rawUrl.indexOf("/", startSearch);
  if (pathStart === -1) return "/";
  const tail = rawUrl.slice(pathStart);
  const stopIdx = tail.search(/[?#]/);
  return stopIdx === -1 ? tail : tail.slice(0, stopIdx);
}

function hasUnsafePathTraversal(rawPathname: string): boolean {
  if (rawPathname.includes("\\") || rawPathname.includes("\0")) return true;
  const lower = rawPathname.toLowerCase();
  if (lower.includes("%00") || lower.includes("%5c") || lower.includes("%2e%2e")) return true;
  if (lower.includes("/.%2e") || lower.includes("/%2e.")) return true;
  return rawPathname.split("/").some((segment) => segment === "..");
}

function buildScopedRobotsTxt(canonicalOrigin: string): string {
  return [
    "User-agent: *",
    "Allow: /",
    "Disallow: /api/",
    "Disallow: /_internal/",
    "Disallow: /tickets",
    "Disallow: /login",
    `Sitemap: ${canonicalOrigin}/sitemap.xml`,
    "",
  ].join("\n");
}

function buildScopedSitemapXml(
  canonicalOrigin: string,
  eventSlugs: readonly string[],
): string {
  const lastmod = "2026-12-10";
  const entries: Array<{ readonly path: string; readonly priority: string; readonly changefreq: string }> = [
    { path: "/", priority: "1.0", changefreq: "daily" },
    ...eventSlugs.map((slug) => ({
      path: `/e/${slug}`,
      priority: "0.9",
      changefreq: "hourly",
    })),
  ];

  const rows = entries
    .map(
      (entry) =>
        `  <url>\n    <loc>${escapeXml(`${canonicalOrigin}${entry.path}`)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>${entry.changefreq}</changefreq>\n    <priority>${entry.priority}</priority>\n  </url>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>\n`;
}

/**
 * Resuelve una solicitud HTTP entrante en el Edge Gateway de `apps/web-storefront`
 * aplicando aislamiento multi-tenant estricto para dominios personalizados Tier 3.
 */
export function resolveCustomHostRequest(
  request: HostRequestLike,
  registry: CustomHostRegistry,
  options: HostParseOptions = {},
): CustomHostRouteResolution {
  const parsedHost = parseAndNormalizeRequestHost(request, options);
  if (!parsedHost.ok) {
    return {
      kind: "invalid_host",
      status: parsedHost.status,
      code: parsedHost.code,
      reason: parsedHost.reason,
      message: parsedHost.message,
    };
  }

  const { hostname, isLocalDevHost } = parsedHost;
  const allowLocalDev = isLocalDevAllowed(options.environment);
  const isStagingEnv = (options.environment ?? "").trim().toLowerCase() === "staging";

  // 1. Dominios principales de plataforma -> passthrough intacto
  if (
    PLATFORM_CANONICAL_HOSTS.has(hostname) ||
    (isStagingEnv && STAGING_PLATFORM_HOSTS.has(hostname)) ||
    (isLocalDevHost && allowLocalDev)
  ) {
    return {
      kind: "platform",
      hostname,
    };
  }

  // 2. Hostname no registrado o inactivo -> fail-closed 404 (cero open redirect, cero feed global)
  const record = registry.lookupActiveHost(hostname);
  if (!record) {
    return {
      kind: "unknown_host",
      status: 404,
      code: "CUSTOM_HOST_NOT_FOUND",
      hostname,
    };
  }

  const canonicalOrigin = `https://${record.hostname}`;
  const url = new URL(request.url);
  const rawUrlPath = extractRawUrlPath(request.url);
  const rawPathname = url.pathname;

  if (hasUnsafePathTraversal(rawUrlPath) || hasUnsafePathTraversal(rawPathname)) {
    return {
      kind: "not_found",
      status: 404,
      code: "INVALID_CUSTOM_HOST_PATH",
      hostname: record.hostname,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      showPoweredBy: true,
    };
  }

  const normalizedPath =
    rawPathname.length > 1 && rawPathname.endsWith("/")
      ? rawPathname.replace(/\/+$/, "") || "/"
      : rawPathname;

  // 3. Estáticos permitidos
  if (isStaticAssetPathname(normalizedPath)) {
    return {
      kind: "custom_host_static",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      pathname: normalizedPath,
    };
  }

  // 4. robots.txt y sitemap.xml acotados estrictamente a este custom host y su organización
  if (normalizedPath === "/robots.txt") {
    return {
      kind: "custom_host_seo",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      pathname: "/robots.txt",
      contentType: "text/plain; charset=utf-8",
      body: buildScopedRobotsTxt(canonicalOrigin),
      cacheTags: [`org:${record.orgSlug}`, `custom-host:${record.hostname}`, "sitemap"],
      showPoweredBy: true,
    };
  }

  if (normalizedPath === "/sitemap.xml" || normalizedPath === "/sitemap-index.xml") {
    const ownedEvents = registry.listEventSlugsByOrg(record.orgSlug);
    return {
      kind: "custom_host_seo",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      pathname: normalizedPath,
      contentType: "application/xml; charset=utf-8",
      body: buildScopedSitemapXml(canonicalOrigin, ownedEvents),
      cacheTags: [`org:${record.orgSlug}`, `custom-host:${record.hostname}`, "sitemap"],
      showPoweredBy: true,
    };
  }

  // 5. Raíz `/` -> reescritura interna al perfil `/o/{orgSlug}`
  if (normalizedPath === "/") {
    const rewrittenPathname = `/o/${record.orgSlug}`;
    return {
      kind: "custom_host_rewrite",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      originalPathname: "/",
      rewrittenPathname,
      rewrittenUrl: `${canonicalOrigin}${rewrittenPathname}${url.search}`,
      cacheTags: [`org:${record.orgSlug}`, `custom-host:${record.hostname}`],
      showPoweredBy: true,
    };
  }

  // 6. Evento `/e/{eventSlug}` — exige pertenencia estricta a `record.orgSlug`
  if (normalizedPath.startsWith("/e/")) {
    const eventSlug = normalizedPath.slice(3).toLowerCase();
    if (
      eventSlug.length === 0 ||
      eventSlug.includes("/") ||
      !registry.isEventOwnedByOrg(eventSlug, record.orgSlug)
    ) {
      return {
        kind: "not_found",
        status: 404,
        code: "CROSS_ORG_EVENT_FORBIDDEN",
        hostname: record.hostname,
        orgSlug: record.orgSlug,
        canonicalOrigin,
        showPoweredBy: true,
      };
    }

    const rewrittenPathname = `/e/${eventSlug}`;
    return {
      kind: "custom_host_rewrite",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      originalPathname: normalizedPath,
      rewrittenPathname,
      rewrittenUrl: `${canonicalOrigin}${rewrittenPathname}${url.search}`,
      cacheTags: [`org:${record.orgSlug}`, `event:${eventSlug}`, `custom-host:${record.hostname}`],
      showPoweredBy: true,
    };
  }

  // 7. Perfil `/o/{targetOrgSlug}` (y `/o/{targetOrgSlug}/past-shows`) — bloquea otras orgs con 404
  if (normalizedPath.startsWith("/o/")) {
    const rest = normalizedPath.slice(3);
    const segments = rest.split("/");
    const targetSlug = (segments[0] ?? "").toLowerCase();
    const isAllowedSubpath =
      segments.length === 1 || (segments.length === 2 && segments[1] === "past-shows");

    if (!isAllowedSubpath || targetSlug !== record.orgSlug) {
      return {
        kind: "not_found",
        status: 404,
        code: "CROSS_ORG_PROFILE_FORBIDDEN",
        hostname: record.hostname,
        orgSlug: record.orgSlug,
        canonicalOrigin,
        showPoweredBy: true,
      };
    }

    const rewrittenPathname =
      segments.length === 2 ? `/o/${record.orgSlug}/past-shows` : `/o/${record.orgSlug}`;
    return {
      kind: "custom_host_rewrite",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      originalPathname: normalizedPath,
      rewrittenPathname,
      rewrittenUrl: `${canonicalOrigin}${rewrittenPathname}${url.search}`,
      cacheTags: [`org:${record.orgSlug}`, `custom-host:${record.hostname}`],
      showPoweredBy: true,
    };
  }

  // 8. Enlace corto RP `/r/{code}` — exige pertenencia a `record.orgSlug` y preserva cookie `ev_rp` host-only
  if (normalizedPath.startsWith("/r/")) {
    const rpCode = normalizedPath.slice(3).toLowerCase();
    if (rpCode.length === 0 || rpCode.includes("/") || !registry.isRpOwnedByOrg(rpCode, record.orgSlug)) {
      return {
        kind: "not_found",
        status: 404,
        code: "CROSS_ORG_RP_FORBIDDEN",
        hostname: record.hostname,
        orgSlug: record.orgSlug,
        canonicalOrigin,
        showPoweredBy: true,
      };
    }

    return {
      kind: "custom_host_rp",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      originalPathname: normalizedPath,
      rewrittenPathname: `/r/${rpCode}`,
      rpCode,
      cookieName: RP_COOKIE_NAME,
      cookieMaxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
      preserveHostCookie: true,
      cachePolicy: "private",
      showPoweredBy: true,
    };
  }

  // 9. Tarjetas OG acotadas al tenant (`/og/org/:slug`, `/og/event/:slug`)
  if (normalizedPath.startsWith("/og/org/")) {
    const slug = normalizedPath.slice(8).toLowerCase();
    if (slug === record.orgSlug) {
      return {
        kind: "custom_host_rewrite",
        status: 200,
        hostname: record.hostname,
        organizationId: record.organizationId,
        orgSlug: record.orgSlug,
        canonicalOrigin,
        originalPathname: normalizedPath,
        rewrittenPathname: `/og/org/${record.orgSlug}`,
        rewrittenUrl: `${canonicalOrigin}/og/org/${record.orgSlug}`,
        cacheTags: [`org:${record.orgSlug}`, `og:org:${record.orgSlug}`, `custom-host:${record.hostname}`],
        showPoweredBy: true,
      };
    }
    return {
      kind: "not_found",
      status: 404,
      code: "CROSS_ORG_PROFILE_FORBIDDEN",
      hostname: record.hostname,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      showPoweredBy: true,
    };
  }

  if (normalizedPath.startsWith("/og/event/")) {
    const eventSlug = normalizedPath.slice(10).toLowerCase();
    if (eventSlug.length > 0 && !eventSlug.includes("/") && registry.isEventOwnedByOrg(eventSlug, record.orgSlug)) {
      return {
        kind: "custom_host_rewrite",
        status: 200,
        hostname: record.hostname,
        organizationId: record.organizationId,
        orgSlug: record.orgSlug,
        canonicalOrigin,
        originalPathname: normalizedPath,
        rewrittenPathname: `/og/event/${eventSlug}`,
        rewrittenUrl: `${canonicalOrigin}/og/event/${eventSlug}`,
        cacheTags: [`org:${record.orgSlug}`, `og:event:${eventSlug}`, `custom-host:${record.hostname}`],
        showPoweredBy: true,
      };
    }
    return {
      kind: "not_found",
      status: 404,
      code: "CROSS_ORG_EVENT_FORBIDDEN",
      hostname: record.hostname,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      showPoweredBy: true,
    };
  }

  // 10. Rutas explícitas de plataforma seguras (`/fees`, `/login`, `/tickets`)
  if (PLATFORM_UTILITY_ROUTES.has(normalizedPath)) {
    const routePath = normalizedPath as "/fees" | "/login" | "/tickets";
    const isPublic = routePath === "/fees";
    return {
      kind: "custom_host_platform_route",
      status: 200,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      canonicalOrigin,
      pathname: routePath,
      cachePolicy: isPublic ? "public" : "private",
      cacheTags: isPublic ? ["static", `custom-host:${record.hostname}`] : [],
      showPoweredBy: true,
    };
  }

  // 11. Cualquier otra ruta (taxonomías globales /cdmx, perfiles de comprador, etc.) -> 404 fail-closed
  return {
    kind: "not_found",
    status: 404,
    code: "CUSTOM_HOST_ROUTE_NOT_FOUND",
    hostname: record.hostname,
    orgSlug: record.orgSlug,
    canonicalOrigin,
    showPoweredBy: true,
  };
}

/**
 * Construye respuesta `302` para `/r/{code}` bajo un dominio personalizado Tier 3,
 * preservando la cookie `ev_rp` estrictamente host-only (sin `Domain=.eventos.now`)
 * con `HttpOnly; SameSite=Lax; Secure` y `Cache-Control: private, no-store`.
 */
export function buildCustomHostRpRedirectResponse(
  resolved: Extract<CustomHostRouteResolution, { readonly kind: "custom_host_rp" }>,
  targetPath: string,
): Response | null {
  if (
    !targetPath.startsWith("/") ||
    targetPath.startsWith("//") ||
    targetPath.includes("\\") ||
    hasControlChars(targetPath)
  ) {
    return null;
  }

  const location = `${resolved.canonicalOrigin}${targetPath}${targetPath.includes("?") ? "&" : "?"}rp=${encodeURIComponent(resolved.rpCode)}`;
  const cookieHeader = [
    `${resolved.cookieName}=${resolved.rpCode}`,
    `Max-Age=${resolved.cookieMaxAgeSeconds}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
  ].join("; ");

  const headers = new Headers({
    Location: location,
    "Cache-Control": "private, no-store",
    "Set-Cookie": cookieHeader,
    Vary: "Host, Cookie",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Eventos-Custom-Host": resolved.hostname,
    "X-Eventos-Org": resolved.orgSlug,
  });

  return new Response(null, { status: 302, headers });
}

/**
 * Aplica cabeceras de seguridad, aislamiento de caché por `Host` y enlace canónico
 * sobre respuestas servidas en un dominio personalizado Tier 3.
 */
export function applyCustomHostResponseHeaders(
  headers: Headers,
  meta: {
    readonly hostname: string;
    readonly orgSlug: string;
    readonly canonicalOrigin: string;
    readonly canonicalPath?: string | undefined;
  },
): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  headers.set("Strict-Transport-Security", "max-age=300");
  headers.set("X-Eventos-Custom-Host", meta.hostname);
  headers.set("X-Eventos-Org", meta.orgSlug);
  headers.set("Vary", "Host, Accept-Encoding");

  if (
    meta.canonicalPath &&
    meta.canonicalPath.startsWith("/") &&
    !meta.canonicalPath.startsWith("//") &&
    !hasControlChars(meta.canonicalPath)
  ) {
    headers.set("Link", `<${meta.canonicalOrigin}${meta.canonicalPath}>; rel="canonical"`);
  }
}

/**
 * Valida dinámicamente la allowlist de hostnames de Cloudflare Turnstile para el Storefront:
 * - Dominios canónicos de plataforma (`eventos.now`, `www.eventos.now`, `studio.eventos.now`)
 * - `localhost` / `127.0.0.1` únicamente en `development` o `test`
 * - Dominios personalizados Tier 3 estrictamente activos (`status === "active" && sslStatus === "active"`)
 */
export function isAllowedTurnstileHostnameForStorefront(
  rawHostname: string | null | undefined,
  registry: Pick<CustomHostRegistry, "lookupActiveHost">,
  environment = "production",
): boolean {
  if (typeof rawHostname !== "string" || rawHostname.length === 0) {
    return false;
  }
  if (hasControlChars(rawHostname) || /\s/.test(rawHostname)) {
    return false;
  }
  if (
    rawHostname.includes("/") ||
    rawHostname.includes(":") ||
    rawHostname.includes("@") ||
    rawHostname.includes("*") ||
    rawHostname.includes(",")
  ) {
    return false;
  }

  const normalized = rawHostname.toLowerCase();
  if (normalized.length > MAX_HOSTNAME_LENGTH || normalized.endsWith(".")) {
    return false;
  }

  if (PLATFORM_TURNSTILE_HOSTS.has(normalized)) {
    return true;
  }

  if (DEV_LOCAL_HOSTS.has(normalized)) {
    return isLocalDevAllowed(environment);
  }

  if (!isStrictCustomTenantHostname(normalized)) {
    return false;
  }

  return registry.lookupActiveHost(normalized) !== null;
}

/**
 * Garantiza el invariante obligatorio de marca `Powered by eventos.now` en `SiteFooter`
 * bajo cualquier dominio personalizado Tier 3 (`showPoweredBy: true` inmutable en white-label).
 */
export function enforceCustomHostPoweredBy<
  T extends { readonly showPoweredBy?: boolean | undefined },
>(props: T, isCustomHost: boolean): T & { readonly showPoweredBy: boolean } {
  return {
    ...props,
    showPoweredBy: isCustomHost ? true : Boolean(props.showPoweredBy),
  };
}
