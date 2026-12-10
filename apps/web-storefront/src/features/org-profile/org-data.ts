/**
 * F1-009 (🟡 Tier Amarillo) — Helpers de Perfil Público `/o/{slug}`,
 * Enlaces Cortos RP `/r/{code}` (cookie 30d segura) y JSON-LD `Organization` anti-XSS.
 *
 * Garantías:
 * - Los compradores normales (ej. `jairbonilla`) jamás resuelven como organizadores -> `null` (404 real).
 * - Todo enlace social exige estrictamente esquema `https://` (cero `javascript:`, `data:`, `http:`).
 * - `buildRpRedirectResponse` emite `302` same-origin con `Cache-Control: private, no-store`
 *   y `Set-Cookie: ev_rp=<code>; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax` (+ `; Secure` en HTTPS).
 */

import { RESERVED_SLUGS } from "@eventos/ticketing-domain/slugs";
import { STOREFRONT_EVENTS, type StorefrontEvent } from "../../data/catalog";

export const RP_COOKIE_NAME = "ev_rp";
export const RP_ATTRIBUTION_MAX_AGE_SECONDS = 2_592_000; // 30 días = 30 * 24 * 60 * 60

const ORG_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RP_CODE_REGEX = /^[a-z0-9_-]{3,32}$/;

interface OrganizerSocialLink {
  readonly id: string;
  readonly network: "instagram" | "website" | "spotify";
  readonly label: string;
  readonly url: string;
}

export interface PublicOrganizerProfile {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly city: string;
  readonly citySlug: string;
  readonly bio: string;
  readonly trustTier: 1 | 2 | 3;
  readonly verifiedBadge: boolean;
  readonly socials: readonly OrganizerSocialLink[];
  readonly upcomingEvents: readonly StorefrontEvent[];
  readonly pastEvents: readonly StorefrontEvent[];
  readonly pastEventsCount: number;
}

export interface RpShortLinkResolution {
  readonly code: string;
  readonly orgSlug: string;
  readonly eventSlug: string | null;
  readonly redirectPath: string;
  readonly targetHref: string;
  readonly promoterName: string;
  readonly cookieName: typeof RP_COOKIE_NAME;
  readonly maxAgeSeconds: typeof RP_ATTRIBUTION_MAX_AGE_SECONDS;
}

interface RawOrgMetadata {
  readonly bio: string;
  readonly socials: readonly OrganizerSocialLink[];
}

interface SeedRpShortLink {
  readonly code: string;
  readonly orgSlug: string;
  readonly eventSlug: string | null;
  readonly redirectPath: string;
  readonly promoterName: string;
  readonly isActive: boolean;
}

const ORG_METADATA_BY_SLUG: Readonly<Record<string, RawOrgMetadata>> = {
  "solaris-mx": {
    bio: "Productora curada de sesiones de organic house y música electrónica al aire libre entre viñedos y arquitectura en Querétaro y Bajío.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@solaris.mx",
        url: "https://instagram.com/solaris.mx",
      },
      {
        id: "web",
        network: "website",
        label: "solarismx.com",
        url: "https://solarismx.com",
      },
    ],
  },
  "distrito-vivo": {
    bio: "Festivales de gran formato y curaduría independiente en Ciudad de México con producción sonora de clase mundial y boletería directa.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@distritovivo.cdmx",
        url: "https://instagram.com/distritovivo.cdmx",
      },
      {
        id: "web",
        network: "website",
        label: "distritovivo.mx",
        url: "https://distritovivo.mx",
      },
    ],
  },
  "boveda-puebla": {
    bio: "Club industrial y colectivo de techno en San Andrés Cholula, Puebla. Sesiones all-night-long en formatos de aforo controlado.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@bovedapuebla",
        url: "https://instagram.com/bovedapuebla",
      },
    ],
  },
  "roma-sound-system": {
    bio: "Bar de escucha Hi-Fi y sesiones de vinilo en la colonia Roma Norte, Ciudad de México. House, jazz y selección analógica semanal.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@romasoundsystem",
        url: "https://instagram.com/romasoundsystem",
      },
      {
        id: "spotify",
        network: "spotify",
        label: "Sesiones Hi-Fi",
        url: "https://open.spotify.com/user/romasoundsystem",
      },
    ],
  },
  "comedia-norte": {
    bio: "Casa de stand-up y giras de comedia en vivo en Barrio Antiguo, Monterrey y el norte de México.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@comedianorte",
        url: "https://instagram.com/comedianorte",
      },
      {
        id: "web",
        network: "website",
        label: "comedianorte.mx",
        url: "https://comedianorte.mx",
      },
    ],
  },
  "colonia-club": {
    bio: "Atardeceres de afro-house y terrazas arquitectónicas en la Colonia Americana de Guadalajara.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@coloniaclub.gdl",
        url: "https://instagram.com/coloniaclub.gdl",
      },
    ],
  },
  "casa-agave": {
    bio: "Experiencias culturales, música acústica en patios coloniales y catas con maestros mezcaleros de Oaxaca.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@casaagave.oax",
        url: "https://instagram.com/casaagave.oax",
      },
    ],
  },
  "selva-sonora": {
    bio: "Santuarios sonoros y sesiones sunrise en la Riviera Maya y Cancún con operación sostenible y acceso QR offline.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@selvasonora.mx",
        url: "https://instagram.com/selvasonora.mx",
      },
      {
        id: "web",
        network: "website",
        label: "selvasonora.mx",
        url: "https://selvasonora.mx",
      },
    ],
  },
  "foro-creativo": {
    bio: "Encuentros de networking, industria musical y tecnología para promotores y creadores independientes en CDMX.",
    socials: [
      {
        id: "web",
        network: "website",
        label: "forocreativo.mx",
        url: "https://forocreativo.mx",
      },
    ],
  },
};

const RP_SHORT_LINKS: readonly SeedRpShortLink[] = [
  {
    code: "diego-cdmx",
    orgSlug: "roma-sound-system",
    eventSlug: "noche-de-vinilo-club-tokio",
    redirectPath: "/e/noche-de-vinilo-club-tokio",
    promoterName: "Diego Morales",
    isActive: true,
  },
  {
    code: "valeria-qro",
    orgSlug: "solaris-mx",
    eventSlug: "solaris-sessions-vinicola-el-marques",
    redirectPath: "/e/solaris-sessions-vinicola-el-marques",
    promoterName: "Valeria Ríos",
    isActive: true,
  },
  {
    code: "sofia-mty",
    orgSlug: "comedia-norte",
    eventSlug: null,
    redirectPath: "/o/comedia-norte",
    promoterName: "Sofía Garza",
    isActive: true,
  },
  {
    code: "mateo-fest",
    orgSlug: "distrito-vivo",
    eventSlug: "nocturna-fest-parque-bicentenario",
    redirectPath: "/e/nocturna-fest-parque-bicentenario",
    promoterName: "Mateo Silva",
    isActive: true,
  },
  {
    code: "inactivo-rp",
    orgSlug: "solaris-mx",
    eventSlug: "solaris-sessions-vinicola-el-marques",
    redirectPath: "/e/solaris-sessions-vinicola-el-marques",
    promoterName: "RP Pausado",
    isActive: false,
  },
];

/**
 * Valida estrictamente que un enlace externo use esquema `https://` limpio
 * sin credenciales embebidas ni esquemas peligrosos (`javascript:`, `data:`, `http:`).
 */
export function sanitizeHttpsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
  return parsed.toString();
}

function isSafeInternalPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

/**
 * Resuelve un perfil público de organización para `/o/{slug}` y Edge SSR (`server.ts`).
 * Los compradores normales (ej. `jairbonilla`) y rutas reservadas devuelven `null` (HTTP 404).
 */
export function resolvePublicOrganizer(rawSlug: string): PublicOrganizerProfile | null {
  const slug = rawSlug.trim().toLowerCase();
  if (
    slug.length < 3 ||
    slug.length > 64 ||
    !ORG_SLUG_REGEX.test(slug) ||
    RESERVED_SLUGS.has(slug)
  ) {
    return null;
  }

  const matchingEvents = STOREFRONT_EVENTS.filter((ev) => ev.organizer.slug === slug);
  if (matchingEvents.length === 0) return null;

  const first = matchingEvents[0]!;
  const upcomingEvents = matchingEvents.filter((ev) => ev.window !== "pasado");
  const pastEvents = matchingEvents.filter((ev) => ev.window === "pasado");
  const meta = ORG_METADATA_BY_SLUG[slug];

  const safeSocials: OrganizerSocialLink[] = [];
  for (const item of meta?.socials ?? []) {
    const cleanUrl = sanitizeHttpsUrl(item.url);
    if (!cleanUrl) continue;
    safeSocials.push({
      id: item.id,
      network: item.network,
      label: item.label,
      url: cleanUrl,
    });
  }

  return {
    id: first.organizer.id,
    slug: first.organizer.slug,
    name: first.organizer.name,
    city: first.city,
    citySlug: first.citySlug,
    bio:
      meta?.bio ??
      `Productora oficial en eventos.now con cobro directo sin custodia en ${first.city}.`,
    trustTier: first.organizer.trustTier,
    verifiedBadge: first.organizer.trustTier >= 2,
    socials: safeSocials,
    upcomingEvents,
    pastEvents,
    pastEventsCount: pastEvents.length,
  };
}

/**
 * Resuelve un código corto de promotor RP (`/r/{code}`).
 * Códigos inactivos, inexistentes o con formato inválido devuelven `null`.
 */
export function resolveRpShortLink(rawCode: string): RpShortLinkResolution | null {
  const code = rawCode.trim().toLowerCase();
  if (!RP_CODE_REGEX.test(code)) return null;

  const entry = RP_SHORT_LINKS.find((item) => item.code === code);
  if (!entry || !entry.isActive) return null;
  if (!isSafeInternalPath(entry.redirectPath)) return null;

  const targetHref = `${entry.redirectPath}?rp=${encodeURIComponent(entry.code)}`;

  return {
    code: entry.code,
    orgSlug: entry.orgSlug,
    eventSlug: entry.eventSlug,
    redirectPath: entry.redirectPath,
    targetHref,
    promoterName: entry.promoterName,
    cookieName: RP_COOKIE_NAME,
    maxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
  };
}

/**
 * Construye respuesta Edge HTTP `302` para `/r/{code}` fijando cookie segura `ev_rp` (30 días)
 * con `Cache-Control: private, no-store` (jamás cachear `Set-Cookie` en Edge).
 * Devuelve `null` si el código no existe o está inactivo para que `server.ts` emita HTTP `404` real.
 */
export function buildRpRedirectResponse(request: Request, rawCode: string): Response | null {
  const resolved = resolveRpShortLink(rawCode);
  if (!resolved) return null;

  const url = new URL(request.url);
  const location = `${url.origin}${resolved.targetHref}`;

  const cookieParts = [
    `${RP_COOKIE_NAME}=${resolved.code}`,
    `Max-Age=${RP_ATTRIBUTION_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (url.protocol === "https:") {
    cookieParts.push("Secure");
  }

  const headers = new Headers({
    Location: location,
    "Cache-Control": "private, no-store",
    "Set-Cookie": cookieParts.join("; "),
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  });

  return new Response(null, { status: 302, headers });
}

/**
 * Construye datos estructurados JSON-LD Schema.org (`Organization` + `BreadcrumbList`)
 * para `/o/{slug}`. Solo incluye URLs `https://` validadas en `sameAs`.
 */
export function buildOrganizerJsonLd(
  origin: string,
  org: PublicOrganizerProfile,
): Record<string, unknown> {
  const orgUrl = `${origin}/o/${org.slug}`;
  const sameAs = org.socials
    .map((s) => sanitizeHttpsUrl(s.url))
    .filter((u): u is string => u !== null);

  const orgNode: Record<string, unknown> = {
    "@type": "Organization",
    name: org.name,
    url: orgUrl,
    description: org.bio,
    address: {
      "@type": "PostalAddress",
      addressLocality: org.city,
      addressCountry: "MX",
    },
  };

  if (sameAs.length > 0) {
    orgNode.sameAs = sameAs;
  }

  if (org.upcomingEvents.length > 0) {
    orgNode.event = org.upcomingEvents.map((ev) => ({
      "@type": "Event",
      name: ev.title,
      startDate: ev.startsAt,
      endDate: ev.endsAt,
      url: `${origin}/e/${ev.slug}`,
      location: {
        "@type": "Place",
        name: ev.venue.name,
        address: {
          "@type": "PostalAddress",
          streetAddress: ev.venue.addressLine,
          addressLocality: ev.venue.cityLabel,
          addressRegion: ev.venue.stateLabel,
          postalCode: ev.venue.postalCode,
          addressCountry: ev.venue.countryCode,
        },
      },
    }));
  }

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Cartelera", item: `${origin}/` },
          { "@type": "ListItem", position: 2, name: org.name, item: orgUrl },
        ],
      },
      orgNode,
    ],
  };
}

/**
 * Serialización segura anti-XSS para `<script type="application/ld+json">` en SSR.
 * Escapa `<`, `>`, `&`, `\u2028` y `\u2029` para impedir cierre prematuro de `</script>`.
 */
export function serializeOrgJsonLdSafe(data: Record<string, unknown>): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
