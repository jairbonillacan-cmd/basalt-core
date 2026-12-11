import type { DirectoryTab, FilterGroup } from "@eventos/ui";
import type { LineItemKind } from "@eventos/ticketing-domain/money";
import {
  CANONICAL_CATEGORIES,
  CANONICAL_CITIES,
  CANONICAL_WINDOWS,
  type CanonicalCategorySlug,
  type CanonicalCitySlug,
  type CanonicalWindowSlug,
} from "../routes/taxonomy/-meta";

export {
  CANONICAL_CATEGORIES,
  CANONICAL_CITIES,
  CANONICAL_WINDOWS,
  type CanonicalCategorySlug,
  type CanonicalCitySlug,
  type CanonicalWindowSlug,
};

interface EventTierOption {
  readonly id: string;
  readonly name: string;
  readonly kind: Extract<LineItemKind, "general" | "table">;
  readonly priceCents: number;
  readonly availability: "InStock" | "LimitedAvailability" | "SoldOut";
  readonly note: string;
  readonly promo2x1?: boolean;
}

export interface StorefrontEvent {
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
  readonly city: string;
  readonly citySlug: CanonicalCitySlug;
  readonly category: CanonicalCategorySlug;
  readonly categoryLabel: string;
  readonly window: CanonicalWindowSlug | "pasado";
  readonly organizer: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly trustTier: 1 | 2 | 3;
  };
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly trending?: boolean;
  readonly statusTag?: "live" | "last";
  readonly statusLabel?: string;
  readonly accentColor: string;
  readonly minPriceCents: number;
  readonly tiers: readonly EventTierOption[];
  readonly keywords: readonly string[];
}

export const STOREFRONT_EVENTS: readonly StorefrontEvent[] = [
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
    city: "Querétaro",
    citySlug: "queretaro",
    category: "musica",
    categoryLabel: "Música",
    window: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      slug: "solaris-mx",
      name: "Solaris MX",
      trustTier: 3,
    },
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: "Cabina de DJ al atardecer entre arcos de piedra y viñedos en Querétaro",
    trending: true,
    statusTag: "last",
    statusLabel: "Últimos boletos",
    accentColor: "#c98541",
    minPriceCents: 95_000,
    tiers: [
      {
        id: "solaris-gen-f2",
        name: "Acceso General · Fase 2",
        kind: "general",
        priceCents: 95_000,
        availability: "LimitedAvailability",
        note: "Acceso 4:00 PM a cierre · 2×1 en pares",
        promo2x1: true,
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
    city: "CDMX",
    citySlug: "cdmx",
    category: "festivales",
    categoryLabel: "Festivales",
    window: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260012",
      slug: "distrito-vivo",
      name: "Distrito Vivo",
      trustTier: 3,
    },
    imageSrc: "/posters/trending-forosol.webp",
    imageAlt: "Escenario monumental al anochecer con monolitos de luz azul y ámbar en Ciudad de México",
    trending: true,
    statusTag: "live",
    statusLabel: "En venta",
    accentColor: "#3b82f6",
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
    keywords: ["festival", "festivales", "indie", "electronica", "cdmx", "bicentenario", "nocturna"],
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
    city: "Puebla",
    citySlug: "puebla",
    category: "musica",
    categoryLabel: "Música",
    window: "este-mes",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260013",
      slug: "boveda-puebla",
      name: "Bóveda Puebla",
      trustTier: 2,
    },
    imageSrc: "/posters/trending-parking.webp",
    imageAlt: "Silueta de DJ en fotografía blanco y negro bajo un haz de luz cenital en bodega industrial",
    trending: true,
    statusTag: "live",
    statusLabel: "En venta",
    accentColor: "#9ca3af",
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
    city: "CDMX",
    citySlug: "cdmx",
    category: "musica",
    categoryLabel: "Música",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260014",
      slug: "roma-sound-system",
      name: "Roma Sound System",
      trustTier: 2,
    },
    imageSrc: "/posters/poster-club-cdmx.webp",
    imageAlt: "Manos mezclando un vinilo en tornamesa analógica con luz carmesí en bar de escucha",
    statusTag: "live",
    statusLabel: "Esta semana",
    accentColor: "#dc2626",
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
    city: "Monterrey",
    citySlug: "monterrey",
    category: "comedia",
    categoryLabel: "Comedia",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260015",
      slug: "comedia-norte",
      name: "Comedia Norte",
      trustTier: 2,
    },
    imageSrc: "/posters/poster-comedia-mty.webp",
    imageAlt: "Micrófono cromado iluminado por un reflector cálido frente a ladrillo y cortinas de terciopelo",
    statusTag: "last",
    statusLabel: "Últimos 18",
    accentColor: "#d97706",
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
    city: "Guadalajara",
    citySlug: "guadalajara",
    category: "musica",
    categoryLabel: "Música",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260016",
      slug: "colonia-club",
      name: "Colonia Club",
      trustTier: 2,
    },
    imageSrc: "/posters/poster-rooftop-gdl.webp",
    imageAlt: "Terraza arquitectónica de arcos terracota al atardecer con cielo magenta en Guadalajara",
    accentColor: "#e11d48",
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
    city: "Oaxaca",
    citySlug: "oaxaca",
    category: "experiencias",
    categoryLabel: "Experiencias",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260017",
      slug: "casa-agave",
      name: "Casa Agave",
      trustTier: 2,
    },
    imageSrc: "/posters/poster-mezcal-oax.webp",
    imageAlt: "Patio colonial iluminado con velas, siluetas de agave y guitarra acústica en Oaxaca",
    accentColor: "#b45309",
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
    city: "Cancún",
    citySlug: "cancun",
    category: "musica",
    categoryLabel: "Música",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260018",
      slug: "selva-sonora",
      name: "Selva Sonora",
      trustTier: 3,
    },
    imageSrc: "/posters/poster-tulum-cancun.webp",
    imageAlt: "Santuario sonoro en la selva maya iluminado con luces ámbar y neblina sobre cenote",
    statusTag: "live",
    statusLabel: "En venta",
    accentColor: "#059669",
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
    city: "CDMX",
    citySlug: "cdmx",
    category: "networking",
    categoryLabel: "Networking",
    window: "esta-semana",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260019",
      slug: "foro-creativo",
      name: "Foro Creativo",
      trustTier: 2,
    },
    imageSrc: "/posters/poster-networking-cdmx.webp",
    imageAlt: "Patio arquitectónico nocturno con arcos de concreto, luz cálida y creadores musicales conversando en Colonia Juárez, CDMX",
    accentColor: "#71717a",
    minPriceCents: 0,
    tiers: [
      {
        id: "net-free",
        name: "Registro General (Gratis)",
        kind: "general",
        priceCents: 0,
        availability: "InStock",
        note: "Acceso gratuito con registro previo · Aforo limitado",
      },
      {
        id: "net-pass",
        name: "Pase Networking + Cóctel",
        kind: "general",
        priceCents: 28_000,
        availability: "InStock",
        note: "Incluye barra de cócteles y acceso preferente",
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
    city: "Querétaro",
    citySlug: "queretaro",
    category: "musica",
    categoryLabel: "Música",
    window: "pasado",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      slug: "solaris-mx",
      name: "Solaris MX",
      trustTier: 3,
    },
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: "Edición pasada en viñedos de Querétaro",
    accentColor: "#78716c",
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
    city: "Puebla",
    citySlug: "puebla",
    category: "musica",
    categoryLabel: "Música",
    window: "pasado",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260013",
      slug: "boveda-puebla",
      name: "Bóveda Puebla",
      trustTier: 2,
    },
    imageSrc: "/posters/trending-parking.webp",
    imageAlt: "Edición pasada en bodega industrial de Cholula",
    accentColor: "#71717a",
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

export const ACTIVE_STOREFRONT_EVENTS = STOREFRONT_EVENTS.filter((e) => e.window !== "pasado");

export function matchesWindowSlug(event: StorefrontEvent, windowSlug: CanonicalWindowSlug): boolean {
  if (event.window === "pasado") return false;
  if (windowSlug === "hoy") return event.id === "019b04a2-8c1e-7a21-b410-9f4a20260104";
  if (windowSlug === "esta-semana") return event.window === "esta-semana";
  return true;
}

export interface QuickPill {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
}

export const QUICK_FILTER_PILLS: readonly QuickPill[] = [
  { id: "all", label: "Todo" },
  { id: "window:esta-semana", label: "Esta semana", count: 6 },
  { id: "city:cdmx", label: "CDMX", count: 3 },
  { id: "city:queretaro", label: "Querétaro", count: 1 },
  { id: "city:puebla", label: "Puebla", count: 1 },
  { id: "city:monterrey", label: "Monterrey", count: 1 },
  { id: "city:guadalajara", label: "Guadalajara", count: 1 },
  { id: "city:oaxaca", label: "Oaxaca", count: 1 },
  { id: "city:cancun", label: "Cancún", count: 1 },
];

export const FILTER_PANEL_GROUPS: readonly FilterGroup[] = [
  {
    id: "quick",
    label: "Fecha",
    options: [
      { id: "all", label: "Todos los próximos", count: 9 },
      { id: "window:hoy", label: "Hoy", count: 1 },
      { id: "window:esta-semana", label: "Esta semana", count: 6 },
      { id: "window:este-mes", label: "Este mes", count: 9 },
    ],
  },
  {
    id: "category",
    label: "Categoría",
    options: [
      { id: "cat:musica", label: "Música", count: 5 },
      { id: "cat:festivales", label: "Festivales", count: 1 },
      { id: "cat:comedia", label: "Comedia", count: 1 },
      { id: "cat:experiencias", label: "Experiencias", count: 1 },
      { id: "cat:networking", label: "Networking", count: 1 },
    ],
  },
  {
    id: "city",
    label: "Ciudad",
    options: [
      { id: "city:cdmx", label: "Ciudad de México", count: 3 },
      { id: "city:queretaro", label: "Querétaro", count: 1 },
      { id: "city:puebla", label: "Puebla", count: 1 },
      { id: "city:monterrey", label: "Monterrey", count: 1 },
      { id: "city:guadalajara", label: "Guadalajara", count: 1 },
      { id: "city:oaxaca", label: "Oaxaca", count: 1 },
      { id: "city:cancun", label: "Cancún", count: 1 },
    ],
  },
];

/** Directorio SEO programático con enlaces crawlables canónicos (RF-01 / ADR-008) */
export function buildSeoDirectoryTabs(): readonly DirectoryTab[] {
  return [
    {
      id: "ciudades",
      label: "Ciudades",
      entries: CANONICAL_CITIES.map((city) => {
        const count = ACTIVE_STOREFRONT_EVENTS.filter((e) => e.citySlug === city.slug).length;
        return {
          id: `seo-city-${city.slug}`,
          label: city.label,
          meta: `${count} ${count === 1 ? "show" : "shows"}`,
          href: `/${city.slug}`,
        };
      }),
    },
    {
      id: "fechas",
      label: "Fechas",
      entries: [
        { id: "seo-win-hoy", label: "Hoy", meta: "1 show", href: "/hoy" },
        { id: "seo-win-week", label: "Esta semana", meta: "6 shows", href: "/esta-semana" },
        { id: "seo-win-month", label: "Este mes", meta: "9 shows", href: "/este-mes" },
        { id: "seo-combo-1", label: "CDMX · Música · Esta semana", meta: "1 show", href: "/cdmx/musica/esta-semana" },
        { id: "seo-combo-2", label: "CDMX · Festivales", meta: "1 show", href: "/cdmx/festivales" },
        { id: "seo-combo-3", label: "Monterrey · Comedia", meta: "1 show", href: "/monterrey/comedia" },
      ],
    },
    {
      id: "categorias",
      label: "Categorías",
      entries: CANONICAL_CATEGORIES.map((cat) => {
        const count = ACTIVE_STOREFRONT_EVENTS.filter((e) => e.category === cat.slug).length;
        return {
          id: `seo-cat-${cat.slug}`,
          label: cat.label,
          meta: `${count} ${count === 1 ? "show" : "shows"}`,
          href: `/${cat.slug}`,
        };
      }),
    },
    {
      id: "organizadores",
      label: "Organizadores",
      entries: Array.from(
        new Map(
          STOREFRONT_EVENTS.map((ev) => [
            ev.organizer.slug,
            {
              id: `o-${ev.organizer.slug}`,
              label: ev.organizer.name,
              meta: `Tier ${ev.organizer.trustTier} · ${ev.city}`,
              href: `/o/${ev.organizer.slug}`,
            },
          ]),
        ).values(),
      ),
    },
  ];
}

export function matchesFilter(event: StorefrontEvent, filterId: string): boolean {
  if (filterId === "all") return event.window !== "pasado";
  if (filterId === "window:hoy") return matchesWindowSlug(event, "hoy");
  if (filterId === "window:esta-semana") return matchesWindowSlug(event, "esta-semana");
  if (filterId === "window:este-mes") return matchesWindowSlug(event, "este-mes");
  if (filterId.startsWith("city:")) return event.window !== "pasado" && event.citySlug === filterId.slice(5);
  if (filterId.startsWith("cat:")) return event.window !== "pasado" && event.category === filterId.slice(4);
  return event.window !== "pasado";
}
