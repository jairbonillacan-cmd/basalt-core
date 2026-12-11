/**
 * F1-001 — Catálogo Público, Taxonomía SEO Programática y Purga por Cache-Tag (`apps/api-core`).
 * Cumple RF-01, ADR-008 y restricciones de esquema `packages/db/src/schema/events.ts`.
 * Todo monto monetario viaja en enteros `priceCents` (MXN centavos), jamás en float.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { timingSafeEqualString } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { validateCsrfOrigin } from "../../auth/session";
import { readOptionalEnvValue } from "../../auth/types";

const CANONICAL_CITIES = [
  { slug: "cdmx", label: "CDMX", fullName: "Ciudad de México", stateLabel: "CDMX" },
  { slug: "queretaro", label: "Querétaro", fullName: "Querétaro", stateLabel: "QRO" },
  { slug: "puebla", label: "Puebla", fullName: "Puebla", stateLabel: "PUE" },
  { slug: "monterrey", label: "Monterrey", fullName: "Monterrey", stateLabel: "NL" },
  { slug: "guadalajara", label: "Guadalajara", fullName: "Guadalajara", stateLabel: "JAL" },
  { slug: "oaxaca", label: "Oaxaca", fullName: "Oaxaca", stateLabel: "OAX" },
  { slug: "cancun", label: "Cancún", fullName: "Cancún", stateLabel: "Q. ROO" },
  { slug: "tulum", label: "Tulum", fullName: "Tulum", stateLabel: "Q. ROO" },
  { slug: "merida", label: "Mérida", fullName: "Mérida", stateLabel: "YUC" },
  { slug: "playa-del-carmen", label: "Playa del Carmen", fullName: "Playa del Carmen", stateLabel: "Q. ROO" },
  { slug: "tijuana", label: "Tijuana", fullName: "Tijuana", stateLabel: "BC" },
] as const;

const CANONICAL_CATEGORIES = [
  { slug: "musica", label: "Música" },
  { slug: "festivales", label: "Festivales" },
  { slug: "comedia", label: "Comedia" },
  { slug: "experiencias", label: "Experiencias" },
  { slug: "networking", label: "Networking" },
  { slug: "teatro", label: "Teatro" },
  { slug: "congresos", label: "Congresos" },
] as const;

const CANONICAL_WINDOWS = [
  { slug: "hoy", label: "Hoy" },
  { slug: "esta-semana", label: "Esta semana" },
  { slug: "este-mes", label: "Este mes" },
] as const;

type CanonicalCitySlug = (typeof CANONICAL_CITIES)[number]["slug"];
type CanonicalCategorySlug = (typeof CANONICAL_CATEGORIES)[number]["slug"];
type CanonicalWindowSlug = (typeof CANONICAL_WINDOWS)[number]["slug"];

interface CatalogTierDto {
  readonly id: string;
  readonly name: string;
  readonly kind: "general" | "table";
  readonly priceCents: number;
  readonly availability: "InStock" | "LimitedAvailability" | "SoldOut";
  readonly note: string;
}

export interface CatalogEventDto {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timezone: string;
  readonly dateLabel: string;
  readonly venue: {
    readonly name: string;
    readonly addressLine: string;
    readonly cityLabel: string;
    readonly stateLabel: string;
    readonly postalCode: string;
    readonly countryCode: "MX";
  };
  readonly citySlug: CanonicalCitySlug;
  readonly cityLabel: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly categoryLabel: string;
  readonly windowSlug: CanonicalWindowSlug | "pasado";
  readonly organizer: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly trustTier: 1 | 2 | 3;
  };
  readonly status: "published" | "sold_out" | "past";
  readonly trending: boolean;
  readonly trendingScore: number;
  readonly statusTag?: "live" | "last";
  readonly statusLabel?: string;
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly accentColor: string;
  readonly currency: "MXN";
  readonly minPriceCents: number;
  readonly tiers: readonly CatalogTierDto[];
  readonly keywords: readonly string[];
}

interface CatalogFacetCount {
  readonly slug: string;
  readonly label: string;
  readonly count: number;
}

export interface CatalogResponseDto {
  readonly events: readonly CatalogEventDto[];
  readonly trending: readonly CatalogEventDto[];
  readonly pastEvents: readonly CatalogEventDto[];
  readonly facets: {
    readonly cities: readonly CatalogFacetCount[];
    readonly categories: readonly CatalogFacetCount[];
    readonly windows: readonly CatalogFacetCount[];
    readonly organizers: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly trustTier: 1 | 2 | 3;
      readonly cityLabel: string;
      readonly count: number;
    }>;
  };
  readonly total: number;
  readonly cacheTags: readonly string[];
  readonly generatedAt: string;
}

export interface TaxonomyManifestDto {
  readonly staticPaths: readonly string[];
  readonly taxonomyPaths: ReadonlyArray<{
    readonly path: string;
    readonly eventCount: number;
    readonly lastmod: string;
  }>;
  readonly organizerPaths: ReadonlyArray<{
    readonly path: string;
    readonly name: string;
    readonly lastmod: string;
  }>;
  readonly eventPaths: ReadonlyArray<{
    readonly path: string;
    readonly slug: string;
    readonly lastmod: string;
  }>;
  readonly generatedAt: string;
}

const SEED_CATALOG_EVENTS: readonly CatalogEventDto[] = [
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    slug: "solaris-sessions-vinicola-el-marques",
    title: "Solaris Sessions · Vinícola El Marqués",
    startsAt: "2026-12-19T16:00:00-06:00",
    endsAt: "2026-12-20T01:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 19 Dic · 4:00 PM",
    venue: {
      name: "Vinícola El Marqués",
      addressLine: "Carretera Estatal 200 Km 22, El Marqués",
      cityLabel: "Querétaro",
      stateLabel: "QRO",
      postalCode: "76240",
      countryCode: "MX",
    },
    citySlug: "queretaro",
    cityLabel: "Querétaro",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      slug: "solaris-mx",
      name: "Solaris MX",
      trustTier: 3,
    },
    status: "published",
    trending: true,
    trendingScore: 98,
    statusTag: "last",
    statusLabel: "Últimos boletos",
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: "Cabina de DJ al atardecer entre arcos de piedra y viñedos en Querétaro",
    accentColor: "#c98541",
    currency: "MXN",
    minPriceCents: 95_000,
    tiers: [
      {
        id: "solaris-gen-f2",
        name: "Acceso General · Fase 2",
        kind: "general",
        priceCents: 95_000,
        availability: "LimitedAvailability",
        note: "Acceso 4:00 PM a cierre",
      },
      {
        id: "solaris-vip-mesa",
        name: "Mesa Viñedo (6 personas)",
        kind: "table",
        priceCents: 1_000_000,
        availability: "InStock",
        note: "Incluye 2 botellas y servicio directo",
      },
    ],
    keywords: ["electronica", "organic house", "viñedo", "dj", "queretaro", "solaris"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260102",
    slug: "nocturna-fest-parque-bicentenario",
    title: "Nocturna Fest 2027 · Parque Bicentenario",
    startsAt: "2027-01-23T15:00:00-06:00",
    endsAt: "2027-01-24T04:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 23 Ene · 3:00 PM",
    venue: {
      name: "Parque Bicentenario",
      addressLine: "Av. 5 de Mayo 290, San Lorenzo Tlaltenango",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "11210",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "festivales",
    categoryLabel: "Festivales",
    windowSlug: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260012",
      slug: "distrito-vivo",
      name: "Distrito Vivo",
      trustTier: 3,
    },
    status: "published",
    trending: true,
    trendingScore: 95,
    statusTag: "live",
    statusLabel: "En venta",
    imageSrc: "/posters/trending-forosol.webp",
    imageAlt: "Escenario monumental al anochecer con monolitos de luz azul y ámbar en Ciudad de México",
    accentColor: "#3b82f6",
    currency: "MXN",
    minPriceCents: 145_000,
    tiers: [
      {
        id: "nocturna-gen-f1",
        name: "General · Fase 1",
        kind: "general",
        priceCents: 145_000,
        availability: "InStock",
        note: "3 escenarios · 14 horas de música",
      },
      {
        id: "nocturna-comfort",
        name: "Zona Comfort Pass",
        kind: "general",
        priceCents: 240_000,
        availability: "InStock",
        note: "Acceso rápido y terrazas con vista",
      },
      {
        id: "nocturna-palco",
        name: "Palco Escenario (8 personas)",
        kind: "table",
        priceCents: 1_850_000,
        availability: "LimitedAvailability",
        note: "Zona elevada y barra dedicada",
      },
    ],
    keywords: ["festival", "indie", "electronica", "cdmx", "bicentenario", "nocturna"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260103",
    slug: "valeria-rios-all-night-long-cholula",
    title: "Valeria Ríos · All Night Long",
    startsAt: "2026-12-18T22:00:00-06:00",
    endsAt: "2026-12-19T06:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Vie 18 Dic · 10:00 PM",
    venue: {
      name: "Warehouse 44 · Cholula",
      addressLine: "Recta a Cholula 440, San Andrés Cholula",
      cityLabel: "Puebla",
      stateLabel: "PUE",
      postalCode: "72810",
      countryCode: "MX",
    },
    citySlug: "puebla",
    cityLabel: "Puebla",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260013",
      slug: "boveda-puebla",
      name: "Bóveda Puebla",
      trustTier: 2,
    },
    status: "published",
    trending: true,
    trendingScore: 91,
    statusTag: "live",
    statusLabel: "En venta",
    imageSrc: "/posters/trending-parking.webp",
    imageAlt: "Silueta de DJ en fotografía blanco y negro bajo un haz de luz cenital en bodega industrial",
    accentColor: "#9ca3af",
    currency: "MXN",
    minPriceCents: 45_000,
    tiers: [
      {
        id: "valeria-early",
        name: "Preventa Club",
        kind: "general",
        priceCents: 45_000,
        availability: "InStock",
        note: "Ingreso antes de medianoche",
      },
      {
        id: "valeria-booth",
        name: "Acceso Booth & Backstage",
        kind: "general",
        priceCents: 95_000,
        availability: "LimitedAvailability",
        note: "Cupo limitado a 40 personas",
      },
    ],
    keywords: ["techno", "warehouse", "cholula", "puebla", "all night long", "club"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260104",
    slug: "noche-de-vinilo-club-tokio",
    title: "Noche de Vinilo · Club Tokio",
    startsAt: "2026-12-10T21:30:00-06:00",
    endsAt: "2026-12-11T03:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Jue 10 Dic · 9:30 PM",
    venue: {
      name: "Departamento Studio · Roma Norte",
      addressLine: "Álvaro Obregón 154, Roma Norte",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "06700",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260014",
      slug: "roma-sound-system",
      name: "Roma Sound System",
      trustTier: 2,
    },
    status: "published",
    trending: false,
    trendingScore: 86,
    statusTag: "live",
    statusLabel: "Hoy / Jue",
    imageSrc: "/posters/poster-club-cdmx.webp",
    imageAlt: "Manos mezclando un vinilo en tornamesa analógica con luz carmesí en bar de escucha",
    accentColor: "#dc2626",
    currency: "MXN",
    minPriceCents: 35_000,
    tiers: [
      {
        id: "tokio-gen",
        name: "Acceso General",
        kind: "general",
        priceCents: 35_000,
        availability: "InStock",
        note: "Audio Hi-Fi Klipsch · Aforo 180",
      },
      {
        id: "tokio-mesa",
        name: "Mesa Cabina (4 personas)",
        kind: "table",
        priceCents: 320_000,
        availability: "InStock",
        note: "Crédito completo en consumo",
      },
    ],
    keywords: ["vinilo", "roma norte", "cdmx", "listening bar", "house", "jazz"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260105",
    slug: "stand-up-sin-filtro-gira-norte",
    title: "Stand-Up Sin Filtro · Gira Norte",
    startsAt: "2026-12-11T20:30:00-06:00",
    endsAt: "2026-12-11T23:00:00-06:00",
    timezone: "America/Monterrey",
    dateLabel: "Vie 11 Dic · 8:30 PM",
    venue: {
      name: "Foro Tims · Barrio Antiguo",
      addressLine: "Morelos 920, Barrio Antiguo",
      cityLabel: "Monterrey",
      stateLabel: "NL",
      postalCode: "64000",
      countryCode: "MX",
    },
    citySlug: "monterrey",
    cityLabel: "Monterrey",
    categorySlug: "comedia",
    categoryLabel: "Comedia",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260015",
      slug: "comedia-norte",
      name: "Comedia Norte",
      trustTier: 2,
    },
    status: "published",
    trending: false,
    trendingScore: 84,
    statusTag: "last",
    statusLabel: "Últimos 18",
    imageSrc: "/posters/poster-comedia-mty.webp",
    imageAlt: "Micrófono cromado iluminado por un reflector cálido frente a ladrillo y cortinas de terciopelo",
    accentColor: "#d97706",
    currency: "MXN",
    minPriceCents: 32_000,
    tiers: [
      {
        id: "mty-pref",
        name: "Zona Preferente",
        kind: "general",
        priceCents: 48_000,
        availability: "LimitedAvailability",
        note: "Asiento numerado frente a escenario",
      },
      {
        id: "mty-gen",
        name: "Zona General",
        kind: "general",
        priceCents: 32_000,
        availability: "InStock",
        note: "Ingreso desde 7:30 PM",
      },
    ],
    keywords: ["stand up", "comedia", "monterrey", "barrio antiguo", "foro tims"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260106",
    slug: "atardecer-afro-house-terraza-americana",
    title: "Atardecer Afro-House · Terraza Americana",
    startsAt: "2026-12-12T17:00:00-06:00",
    endsAt: "2026-12-13T00:30:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 12 Dic · 5:00 PM",
    venue: {
      name: "Terraza Chapultepec",
      addressLine: "Av. Chapultepec Sur 480, Col. Americana",
      cityLabel: "Guadalajara",
      stateLabel: "JAL",
      postalCode: "44160",
      countryCode: "MX",
    },
    citySlug: "guadalajara",
    cityLabel: "Guadalajara",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260016",
      slug: "colonia-club",
      name: "Colonia Club",
      trustTier: 2,
    },
    status: "published",
    trending: false,
    trendingScore: 82,
    imageSrc: "/posters/poster-rooftop-gdl.webp",
    imageAlt: "Terraza arquitectónica de arcos terracota al atardecer con cielo magenta en Guadalajara",
    accentColor: "#e11d48",
    currency: "MXN",
    minPriceCents: 52_000,
    tiers: [
      {
        id: "gdl-sunset",
        name: "Sunset Access",
        kind: "general",
        priceCents: 52_000,
        availability: "InStock",
        note: "Incluye bebida de bienvenida antes de 6:30 PM",
      },
      {
        id: "gdl-lounge",
        name: "Mesa Terraza (6 personas)",
        kind: "table",
        priceCents: 650_000,
        availability: "InStock",
        note: "Ubicación panorámica",
      },
    ],
    keywords: ["afro house", "rooftop", "guadalajara", "americana", "chapultepec", "atardecer"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260107",
    slug: "sesion-acustica-mezcal-de-autor",
    title: "Sesión Acústica & Mezcal de Autor",
    startsAt: "2026-12-12T19:00:00-06:00",
    endsAt: "2026-12-12T23:30:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 12 Dic · 7:00 PM",
    venue: {
      name: "Patio San Agustín",
      addressLine: "Macedonio Alcalá 310, Centro Histórico",
      cityLabel: "Oaxaca",
      stateLabel: "OAX",
      postalCode: "68000",
      countryCode: "MX",
    },
    citySlug: "oaxaca",
    cityLabel: "Oaxaca",
    categorySlug: "experiencias",
    categoryLabel: "Experiencias",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260017",
      slug: "casa-agave",
      name: "Casa Agave",
      trustTier: 2,
    },
    status: "published",
    trending: false,
    trendingScore: 79,
    imageSrc: "/posters/poster-mezcal-oax.webp",
    imageAlt: "Patio colonial iluminado con velas, siluetas de agave y guitarra acústica en Oaxaca",
    accentColor: "#b45309",
    currency: "MXN",
    minPriceCents: 38_000,
    tiers: [
      {
        id: "oax-cata",
        name: "Concierto + Cata de 3 Mezcales",
        kind: "general",
        priceCents: 60_000,
        availability: "InStock",
        note: "Maestros mezcaleros de Matatlán",
      },
      {
        id: "oax-solo",
        name: "Entrada General Concierto",
        kind: "general",
        priceCents: 38_000,
        availability: "InStock",
        note: "Acceso al patio central",
      },
    ],
    keywords: ["oaxaca", "mezcal", "acustico", "experiencias", "cultura", "patio"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260108",
    slug: "ritual-selva-sunrise-set",
    title: "Ritual Selva · Sunrise Set",
    startsAt: "2026-12-13T18:00:00-05:00",
    endsAt: "2026-12-14T06:00:00-05:00",
    timezone: "America/Cancun",
    dateLabel: "Dom 13 Dic · 6:00 PM",
    venue: {
      name: "Cenote Club · Zona Hotelera",
      addressLine: "Blvd. Kukulcán Km 14.5, Zona Hotelera",
      cityLabel: "Cancún",
      stateLabel: "Q. ROO",
      postalCode: "77500",
      countryCode: "MX",
    },
    citySlug: "cancun",
    cityLabel: "Cancún",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260018",
      slug: "selva-sonora",
      name: "Selva Sonora",
      trustTier: 3,
    },
    status: "published",
    trending: false,
    trendingScore: 88,
    statusTag: "live",
    statusLabel: "En venta",
    imageSrc: "/posters/poster-tulum-cancun.webp",
    imageAlt: "Santuario sonoro en la selva maya iluminado con luces ámbar y neblina sobre cenote",
    accentColor: "#059669",
    currency: "MXN",
    minPriceCents: 120_000,
    tiers: [
      {
        id: "cun-gen",
        name: "General · Fase 2",
        kind: "general",
        priceCents: 120_000,
        availability: "InStock",
        note: "Shuttle incluido desde km 12",
      },
      {
        id: "cun-mesa",
        name: "Mesa Cenote (8 personas)",
        kind: "table",
        priceCents: 1_400_000,
        availability: "LimitedAvailability",
        note: "Mesa junto al agua + servicio dedicado",
      },
    ],
    keywords: ["cancun", "tulum", "riviera maya", "selva", "cenote", "electronica"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260109",
    slug: "mesa-abierta-promotores-tech-mx",
    title: "Mesa Abierta: Promotores & Tech MX",
    startsAt: "2026-12-16T19:30:00-06:00",
    endsAt: "2026-12-16T23:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Mié 16 Dic · 7:30 PM",
    venue: {
      name: "Casa Versalles · Juárez",
      addressLine: "Versalles 92, Col. Juárez",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "06600",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "networking",
    categoryLabel: "Networking",
    windowSlug: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260019",
      slug: "foro-creativo",
      name: "Foro Creativo",
      trustTier: 2,
    },
    status: "published",
    trending: false,
    trendingScore: 76,
    imageSrc: "/posters/poster-club-cdmx.webp",
    imageAlt: "Encuentro nocturno de promotores y creadores musicales en Ciudad de México",
    accentColor: "#71717a",
    currency: "MXN",
    minPriceCents: 28_000,
    tiers: [
      {
        id: "net-pass",
        name: "Pase Networking + Cóctel",
        kind: "general",
        priceCents: 28_000,
        availability: "InStock",
        note: "Aforo limitado a 90 invitados",
      },
    ],
    keywords: ["networking", "promotores", "cdmx", "juarez", "industria musical"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260110",
    slug: "noche-de-cosecha-vinicola-otono",
    title: "Noche de Cosecha · Edición Otoño",
    startsAt: "2026-11-14T17:00:00-06:00",
    endsAt: "2026-11-15T01:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 14 Nov · 5:00 PM",
    venue: {
      name: "Vinícola El Marqués",
      addressLine: "Carretera Estatal 200 Km 22, El Marqués",
      cityLabel: "Querétaro",
      stateLabel: "QRO",
      postalCode: "76240",
      countryCode: "MX",
    },
    citySlug: "queretaro",
    cityLabel: "Querétaro",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "pasado",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      slug: "solaris-mx",
      name: "Solaris MX",
      trustTier: 3,
    },
    status: "past",
    trending: false,
    trendingScore: 0,
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: "Edición pasada en viñedos de Querétaro",
    accentColor: "#78716c",
    currency: "MXN",
    minPriceCents: 90_000,
    tiers: [
      {
        id: "past-qro",
        name: "Agotado",
        kind: "general",
        priceCents: 90_000,
        availability: "SoldOut",
        note: "Evento finalizado",
      },
    ],
    keywords: ["pasado", "queretaro", "solaris"],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260111",
    slug: "industrial-session-08-cholula",
    title: "Industrial Session 08 · Cholula",
    startsAt: "2026-11-20T22:00:00-06:00",
    endsAt: "2026-11-21T05:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Vie 20 Nov · 10:00 PM",
    venue: {
      name: "Warehouse 44 · Cholula",
      addressLine: "Recta a Cholula 440, San Andrés Cholula",
      cityLabel: "Puebla",
      stateLabel: "PUE",
      postalCode: "72810",
      countryCode: "MX",
    },
    citySlug: "puebla",
    cityLabel: "Puebla",
    categorySlug: "musica",
    categoryLabel: "Música",
    windowSlug: "pasado",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260013",
      slug: "boveda-puebla",
      name: "Bóveda Puebla",
      trustTier: 2,
    },
    status: "past",
    trending: false,
    trendingScore: 0,
    imageSrc: "/posters/trending-parking.webp",
    imageAlt: "Edición pasada en bodega industrial de Cholula",
    accentColor: "#71717a",
    currency: "MXN",
    minPriceCents: 40_000,
    tiers: [
      {
        id: "past-pue",
        name: "Agotado",
        kind: "general",
        priceCents: 40_000,
        availability: "SoldOut",
        note: "Evento finalizado",
      },
    ],
    keywords: ["pasado", "puebla", "techno"],
  },
];

const citySlugSet = new Set<string>(CANONICAL_CITIES.map((c) => c.slug));
const categorySlugSet = new Set<string>(CANONICAL_CATEGORIES.map((c) => c.slug));
const windowSlugSet = new Set<string>(CANONICAL_WINDOWS.map((w) => w.slug));

const dynamicCatalogEvents = new Map<string, CatalogEventDto>();
const cancelledCatalogEventIds = new Set<string>();

export function upsertCatalogEvent(event: CatalogEventDto): void {
  cancelledCatalogEventIds.delete(event.id);
  dynamicCatalogEvents.set(event.id, event);
}

export function removeCatalogEvent(eventId: string): void {
  dynamicCatalogEvents.delete(eventId);
  cancelledCatalogEventIds.add(eventId);
}

function getLiveCatalogEvents(): readonly CatalogEventDto[] {
  const out: CatalogEventDto[] = [];
  for (const seed of SEED_CATALOG_EVENTS) {
    if (cancelledCatalogEventIds.has(seed.id)) continue;
    const override = dynamicCatalogEvents.get(seed.id);
    out.push(override ?? seed);
  }
  for (const [id, ev] of dynamicCatalogEvents.entries()) {
    if (cancelledCatalogEventIds.has(id)) continue;
    if (!SEED_CATALOG_EVENTS.some((s) => s.id === id)) {
      out.push(ev);
    }
  }
  return out;
}

const CACHE_TAG_RE = /^(feed|static|sitemap|(city|cat|org|event):[a-z0-9-]+)$/;

function parsePurgeTags(input: unknown): readonly string[] | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== "tags") return null;
  const rawTags = (input as { tags?: unknown }).tags;
  if (!Array.isArray(rawTags) || rawTags.length < 1 || rawTags.length > 50) return null;
  const valid: string[] = [];
  for (const tag of rawTags) {
    if (typeof tag !== "string" || !CACHE_TAG_RE.test(tag)) return null;
    valid.push(tag);
  }
  return valid;
}

/** Registro de llaves en Workers Cache por Cache-Tag para purga determinista <5s */
const tagToCacheUrls = new Map<string, Set<string>>();

function trackCacheTags(cacheKeyUrl: string, tags: readonly string[]): void {
  for (const tag of tags) {
    let urls = tagToCacheUrls.get(tag);
    if (!urls) {
      urls = new Set<string>();
      tagToCacheUrls.set(tag, urls);
    }
    urls.add(cacheKeyUrl);
  }
}

async function getCatalogCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  return caches.open("eventos-catalog");
}

export async function purgeCatalogCacheTags(tags: readonly string[]): Promise<{
  readonly purgedTags: readonly string[];
  readonly purgedUrls: number;
  readonly durationMs: number;
}> {
  const started = performance.now();
  const urlsToDelete = new Set<string>();

  for (const tag of tags) {
    const tracked = tagToCacheUrls.get(tag);
    if (tracked) {
      for (const u of tracked) urlsToDelete.add(u);
      tagToCacheUrls.delete(tag);
    }
  }

  let deleted = 0;
  const cache = await getCatalogCache();
  if (cache) {
    for (const url of urlsToDelete) {
      const removed = await cache.delete(new Request(url, { method: "GET" }));
      if (removed) deleted += 1;
    }
  }

  return {
    purgedTags: tags,
    purgedUrls: deleted,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

function matchesWindow(event: CatalogEventDto, windowSlug?: string): boolean {
  if (!windowSlug) return event.status !== "past";
  if (windowSlug === "hoy") return event.id === "019b04a2-8c1e-7a21-b410-9f4a20260104";
  if (windowSlug === "esta-semana") return event.windowSlug === "esta-semana";
  if (windowSlug === "este-mes") return event.status !== "past";
  return false;
}

export function queryCatalog(params: {
  city?: string | undefined;
  category?: string | undefined;
  window?: string | undefined;
  includePast?: boolean;
}): CatalogResponseDto {
  const liveEvents = getLiveCatalogEvents();
  const activeAll = liveEvents.filter((e) => e.status !== "past");
  const pastEvents = params.includePast
    ? liveEvents.filter((e) => e.status === "past")
    : [];

  const events = activeAll.filter((ev) => {
    if (params.city && ev.citySlug !== params.city) return false;
    if (params.category && ev.categorySlug !== params.category) return false;
    if (params.window && !matchesWindow(ev, params.window)) return false;
    return true;
  });

  const trending = events
    .filter((ev) => ev.trending)
    .sort((a, b) => b.trendingScore - a.trendingScore);

  const cities: CatalogFacetCount[] = CANONICAL_CITIES.map((c) => ({
    slug: c.slug,
    label: c.label,
    count: activeAll.filter((e) => e.citySlug === c.slug).length,
  })).filter((c) => c.count > 0);

  const categories: CatalogFacetCount[] = CANONICAL_CATEGORIES.map((cat) => ({
    slug: cat.slug,
    label: cat.label,
    count: activeAll.filter((e) => e.categorySlug === cat.slug).length,
  })).filter((c) => c.count > 0);

  const windows: CatalogFacetCount[] = CANONICAL_WINDOWS.map((w) => ({
    slug: w.slug,
    label: w.label,
    count: activeAll.filter((e) => matchesWindow(e, w.slug)).length,
  })).filter((w) => w.count > 0);

  const orgMap = new Map<
    string,
    { slug: string; name: string; trustTier: 1 | 2 | 3; cityLabel: string; count: number }
  >();
  for (const ev of activeAll) {
    const existing = orgMap.get(ev.organizer.slug);
    if (existing) {
      existing.count += 1;
    } else {
      orgMap.set(ev.organizer.slug, {
        slug: ev.organizer.slug,
        name: ev.organizer.name,
        trustTier: ev.organizer.trustTier,
        cityLabel: ev.cityLabel,
        count: 1,
      });
    }
  }

  const cacheTags = ["feed"];
  if (params.city) cacheTags.push(`city:${params.city}`);
  if (params.category) cacheTags.push(`cat:${params.category}`);
  for (const ev of events) {
    if (!params.city) {
      const cityTag = `city:${ev.citySlug}`;
      if (!cacheTags.includes(cityTag)) cacheTags.push(cityTag);
    }
  }

  // Redondeo al minuto (regla Hyperdrive / determinismo de caché)
  const now = new Date();
  now.setSeconds(0, 0);

  return {
    events,
    trending,
    pastEvents,
    facets: {
      cities,
      categories,
      windows,
      organizers: Array.from(orgMap.values()),
    },
    total: events.length,
    cacheTags,
    generatedAt: now.toISOString(),
  };
}

/** Genera manifiesto de sitemaps particionados únicamente con rutas >= 1 evento activo (ADR-008 §3.2) */
export function buildTaxonomyManifest(): TaxonomyManifestDto {
  const activeAll = getLiveCatalogEvents().filter((e) => e.status !== "past");
  const lastmod = "2026-12-09";
  const taxonomyPaths: Array<{ path: string; eventCount: number; lastmod: string }> = [];

  // Nivel 1: /{city}, /{category}, /{window}
  for (const city of CANONICAL_CITIES) {
    const count = activeAll.filter((e) => e.citySlug === city.slug).length;
    if (count > 0) taxonomyPaths.push({ path: `/${city.slug}`, eventCount: count, lastmod });
  }
  for (const cat of CANONICAL_CATEGORIES) {
    const count = activeAll.filter((e) => e.categorySlug === cat.slug).length;
    if (count > 0) taxonomyPaths.push({ path: `/${cat.slug}`, eventCount: count, lastmod });
  }
  for (const win of CANONICAL_WINDOWS) {
    const count = activeAll.filter((e) => matchesWindow(e, win.slug)).length;
    if (count > 0) taxonomyPaths.push({ path: `/${win.slug}`, eventCount: count, lastmod });
  }

  // Nivel 2: /{city}/{category}, /{city}/{window}, /{category}/{window}
  for (const city of CANONICAL_CITIES) {
    for (const cat of CANONICAL_CATEGORIES) {
      const count = activeAll.filter(
        (e) => e.citySlug === city.slug && e.categorySlug === cat.slug,
      ).length;
      if (count > 0) {
        taxonomyPaths.push({ path: `/${city.slug}/${cat.slug}`, eventCount: count, lastmod });
      }
    }
    for (const win of CANONICAL_WINDOWS) {
      const count = activeAll.filter(
        (e) => e.citySlug === city.slug && matchesWindow(e, win.slug),
      ).length;
      if (count > 0) {
        taxonomyPaths.push({ path: `/${city.slug}/${win.slug}`, eventCount: count, lastmod });
      }
    }
  }
  for (const cat of CANONICAL_CATEGORIES) {
    for (const win of CANONICAL_WINDOWS) {
      const count = activeAll.filter(
        (e) => e.categorySlug === cat.slug && matchesWindow(e, win.slug),
      ).length;
      if (count > 0) {
        taxonomyPaths.push({ path: `/${cat.slug}/${win.slug}`, eventCount: count, lastmod });
      }
    }
  }

  // Nivel 3: /{city}/{category}/{window}
  for (const city of CANONICAL_CITIES) {
    for (const cat of CANONICAL_CATEGORIES) {
      for (const win of CANONICAL_WINDOWS) {
        const count = activeAll.filter(
          (e) =>
            e.citySlug === city.slug &&
            e.categorySlug === cat.slug &&
            matchesWindow(e, win.slug),
        ).length;
        if (count > 0) {
          taxonomyPaths.push({
            path: `/${city.slug}/${cat.slug}/${win.slug}`,
            eventCount: count,
            lastmod,
          });
        }
      }
    }
  }

  const orgSeen = new Set<string>();
  const organizerPaths: Array<{ path: string; name: string; lastmod: string }> = [];
  for (const ev of activeAll) {
    if (!orgSeen.has(ev.organizer.slug)) {
      orgSeen.add(ev.organizer.slug);
      organizerPaths.push({
        path: `/o/${ev.organizer.slug}`,
        name: ev.organizer.name,
        lastmod,
      });
    }
  }

  const eventPaths = activeAll.map((ev) => ({
    path: `/e/${ev.slug}`,
    slug: ev.slug,
    lastmod,
  }));

  const now = new Date();
  now.setSeconds(0, 0);

  return {
    staticPaths: ["/", "/fees"],
    taxonomyPaths,
    organizerPaths,
    eventPaths,
    generatedAt: now.toISOString(),
  };
}

type CatalogAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

interface CatalogRoutesOptions {
  readonly authService?: AuthService | undefined;
  readonly purgeSecretOverride?: string | undefined;
  readonly resolveOrgSlug?: ((orgId: string) => string | null) | undefined;
}

function catalogError(
  c: Context<CatalogAppEnv>,
  message: string,
  status: ContentfulStatusCode = 400,
  code = "VALIDATION_ERROR",
): Response {
  const requestId = c.get("requestId") || generateUuidV7();
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      error: {
        code,
        message,
        retryable: false,
        request_id: requestId,
      },
    },
    status,
  );
}

function extractPurgeSecretCandidate(c: Context<CatalogAppEnv>): string | null {
  const headerSecret = c.req.header("X-Internal-Purge-Secret")?.trim();
  if (headerSecret && headerSecret.length > 0) return headerSecret;
  const authHeader = c.req.header("Authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token.length > 0) return token;
  }
  return null;
}

export function createCatalogRoutes(options: CatalogRoutesOptions = {}): Hono<CatalogAppEnv> {
  const router = new Hono<CatalogAppEnv>();

  router.get("/", async (c) => {
    const city = c.req.query("city")?.trim().toLowerCase() || undefined;
    const category = c.req.query("category")?.trim().toLowerCase() || undefined;
    const windowSlug = c.req.query("window")?.trim().toLowerCase() || undefined;
    const includePast = c.req.query("includePast") === "true";

    if (city && !citySlugSet.has(city)) {
      return catalogError(c, `Ciudad de taxonomía inválida: "${city}".`);
    }
    if (category && !categorySlugSet.has(category)) {
      return catalogError(c, `Categoría de taxonomía inválida: "${category}".`);
    }
    if (windowSlug && !windowSlugSet.has(windowSlug)) {
      return catalogError(c, `Ventana temporal inválida: "${windowSlug}".`);
    }

    // Llave de caché normalizada (sin parámetros de marketing utm_*, fbclid, rp)
    const canonicalUrl = new URL("https://api.eventos.now/api/v1/catalog");
    if (city) canonicalUrl.searchParams.set("city", city);
    if (category) canonicalUrl.searchParams.set("category", category);
    if (windowSlug) canonicalUrl.searchParams.set("window", windowSlug);
    if (includePast) canonicalUrl.searchParams.set("includePast", "true");
    const cacheKeyUrl = canonicalUrl.toString();
    const cacheKeyReq = new Request(cacheKeyUrl, { method: "GET" });

    const cache = await getCatalogCache();
    if (cache) {
      const cached = await cache.match(cacheKeyReq);
      if (cached) {
        const hitRes = new Response(cached.body, cached);
        hitRes.headers.set("X-Cache", "HIT");
        hitRes.headers.set("X-Request-Id", c.get("requestId"));
        return hitRes;
      }
    }

    const payload = queryCatalog({ city, category, window: windowSlug, includePast });
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
      "Cache-Tag": payload.cacheTags.join(","),
      "X-Cache": "MISS",
      "X-Request-Id": c.get("requestId"),
    });

    const response = new Response(JSON.stringify(payload), { status: 200, headers });

    if (cache) {
      await cache.put(cacheKeyReq, response.clone());
      trackCacheTags(cacheKeyUrl, payload.cacheTags);
    }

    return response;
  });

  router.get("/taxonomy", async (c) => {
    const cacheKeyUrl = "https://api.eventos.now/api/v1/catalog/taxonomy";
    const cacheKeyReq = new Request(cacheKeyUrl, { method: "GET" });
    const cache = await getCatalogCache();

    if (cache) {
      const cached = await cache.match(cacheKeyReq);
      if (cached) {
        const hitRes = new Response(cached.body, cached);
        hitRes.headers.set("X-Cache", "HIT");
        hitRes.headers.set("X-Request-Id", c.get("requestId"));
        return hitRes;
      }
    }

    const manifest = buildTaxonomyManifest();
    const tags = ["sitemap", "feed"];
    const response = new Response(JSON.stringify(manifest), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=7200",
        "Cache-Tag": tags.join(","),
        "X-Cache": "MISS",
        "X-Request-Id": c.get("requestId"),
      },
    });

    if (cache) {
      await cache.put(cacheKeyReq, response.clone());
      trackCacheTags(cacheKeyUrl, tags);
    }

    return response;
  });

  router.post("/cache/purge", async (c) => {
    c.header("Cache-Control", "private, no-store");

    // Autenticación obligatoria fail-closed: secreto interno (`CACHE_PURGE_SECRET`) O sesión owner/admin con CSRF Origin
    const configuredSecret =
      options.purgeSecretOverride ?? readOptionalEnvValue(c.env, "CACHE_PURGE_SECRET");
    const providedSecret = extractPurgeSecretCandidate(c);

    let authMode: "none" | "internal_secret" | "user_session" = "none";
    let sawInvalidCredentials = false;
    const allowedOrgSlugs = new Set<string>();

    if (providedSecret !== null) {
      if (configuredSecret && configuredSecret.length >= 16) {
        if (await timingSafeEqualString(providedSecret, configuredSecret)) {
          authMode = "internal_secret";
        }
      }
      if (authMode !== "internal_secret") {
        sawInvalidCredentials = true;
      }
    }

    if (authMode === "none" && !sawInvalidCredentials && options.authService) {
      const cfg = options.authService.resolveConfig(c.env);
      const auth = await options.authService.authenticateRequest(c.req.raw, c.env);
      if (auth.authenticated) {
        const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
        if (!csrf.ok) {
          return catalogError(
            c,
            "Origen no autorizado para purgar caché de catálogo.",
            403,
            "CSRF_ORIGIN_FORBIDDEN",
          );
        }
        const memberships = await options.authService.resolveUserMemberships(auth.user.id, c.env);
        const privilegedMemberships = memberships.filter(
          (m) => m.role === "owner" || m.role === "admin",
        );
        if (
          privilegedMemberships.length > 0 &&
          auth.user.emailVerified &&
          !auth.user.isShadowGuest
        ) {
          const liveEvents = getLiveCatalogEvents();
          for (const membership of privilegedMemberships) {
            const resolvedSlug =
              options.resolveOrgSlug?.(membership.organizationId) ??
              liveEvents.find((ev) => ev.organizer.id === membership.organizationId)?.organizer
                .slug ??
              null;
            if (resolvedSlug) {
              allowedOrgSlugs.add(resolvedSlug.toLowerCase());
            }
          }
          authMode = "user_session";
        } else {
          sawInvalidCredentials = true;
        }
      }
    }

    if (authMode === "none") {
      if (sawInvalidCredentials) {
        return catalogError(
          c,
          "No tienes permiso para purgar etiquetas de caché del catálogo.",
          403,
          "RBAC_FORBIDDEN",
        );
      }
      return catalogError(
        c,
        "Se requiere autenticación autorizada para purgar la caché del catálogo.",
        401,
        "AUTH_REQUIRED",
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return catalogError(c, "Cuerpo JSON inválido para purga de caché.");
    }

    const tags = parsePurgeTags(body);
    if (!tags) {
      return catalogError(c, "Etiquetas Cache-Tag inválidas.");
    }

    // Aislamiento estricto por tenant: sesiones de usuario (owner/admin) SOLO pueden purgar
    // etiquetas `org:<slug>` de organizaciones que administran; jamás tags globales ni de otros tenants.
    if (authMode === "user_session") {
      const hasUnauthorizedTag = tags.some((tag) => {
        if (!tag.startsWith("org:")) return true;
        const targetSlug = tag.slice("org:".length).toLowerCase();
        return targetSlug.length === 0 || !allowedOrgSlugs.has(targetSlug);
      });
      if (hasUnauthorizedTag) {
        return catalogError(
          c,
          "Solo puedes purgar etiquetas org:<slug> de organizaciones donde eres owner o admin.",
          403,
          "RBAC_FORBIDDEN",
        );
      }
    }

    const result = await purgeCatalogCacheTags(tags);
    return c.json({ ok: true, ...result }, 200);
  });

  return router;
}
