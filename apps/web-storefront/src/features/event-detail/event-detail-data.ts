/**
 * Datos estáticos de evento público `/e/{slug}`, fases auto-advance, reglas promo y JSON-LD.
 * Sin imports de `@eventos/ticketing-domain/money` para mantener liviano el chunk inicial de `/e/$slug`;
 * el cálculo BIGINT de carrito y comisiones vive diferido en `event-pricing.ts` (`EventPurchasePanel`).
 */

import { STOREFRONT_EVENTS, type StorefrontEvent } from "../../data/catalog";

type StorefrontPhaseStatus = "active" | "scheduled" | "sold_out" | "ended";

export interface StorefrontPhase {
  readonly id: string;
  readonly ticketTypeId: string;
  readonly name: string;
  readonly priceCents: number;
  readonly capacity: number;
  readonly available: number;
  readonly status: StorefrontPhaseStatus;
  readonly autoAdvance: boolean;
  readonly autoAdvanced: boolean;
  readonly promo2x1: boolean;
  readonly minPerOrder: number;
  readonly maxPerOrder: number;
  readonly note: string;
}

interface StorefrontTicketType {
  readonly id: string;
  readonly name: string;
  readonly kind: "general" | "table";
  readonly description: string;
  readonly seatsPerUnit: number;
  readonly activeReleaseId: string | null;
  readonly phases: readonly StorefrontPhase[];
}

export interface StorefrontPromoRule {
  readonly code: string;
  readonly discountType: "percent_bps" | "fixed_cents";
  readonly discountValue: bigint;
  readonly minPurchaseCents: number;
  readonly label: string;
}

export interface StorefrontEventDetail {
  readonly event: StorefrontEvent;
  readonly subtitle: string;
  readonly description: string;
  readonly ageRestriction: string;
  readonly allowMixedCart: boolean;
  readonly maxTicketsPerOrder: number;
  readonly lineup: readonly string[];
  readonly ticketTypes: readonly StorefrontTicketType[];
  readonly promoRules: readonly StorefrontPromoRule[];
}

function deterministicUuid(evIdx: number, tierIdx: number, suffix: number): string {
  const block = String((evIdx + 1) * 100 + (tierIdx + 1) * 10 + suffix).padStart(4, "0");
  return `019b04a2-8c1e-7a21-b410-9f4a2027${block}`;
}

const FLAGSHIP_OVERLAYS: Readonly<
  Record<
    string,
    {
      readonly subtitle: string;
      readonly description: string;
      readonly ageRestriction: string;
      readonly maxTicketsPerOrder: number;
      readonly lineup: readonly string[];
      readonly ticketTypes: readonly StorefrontTicketType[];
      readonly promoRules: readonly StorefrontPromoRule[];
    }
  >
> = {
  "solaris-sessions-vinicola-el-marques": {
    subtitle: "Organic house al atardecer entre viñedos y arcos de piedra en Querétaro",
    description:
      "Sesión extendida al aire libre en Vinícola El Marqués con producción sonora Funktion-One, barra de vinos locales, boletos generales con 2x1 automático en pares y mesas VIP con servicio dedicado.",
    ageRestriction: "+18 con identificación oficial vigente",
    maxTicketsPerOrder: 10,
    lineup: ["Sébastien Léger (Live)", "Mita Gami", "Noor & Calma", "Mateo del Valle"],
    ticketTypes: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20261100",
        name: "Acceso General",
        kind: "general",
        description:
          "Acceso general al jardín de viñedos de 4:00 PM a cierre. Fases escalonadas con auto-advance automático.",
        seatsPerUnit: 1,
        activeReleaseId: "019b04a2-8c1e-7a21-b410-9f4a20261102",
        phases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261101",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 1 (Early Bird)",
            priceCents: 75_000,
            capacity: 50,
            available: 0,
            status: "sold_out",
            autoAdvance: true,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 8,
            note: "Fase 1 agotada · avanzó automáticamente a Fase 2",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261102",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 2",
            priceCents: 95_000,
            capacity: 60,
            available: 24,
            status: "active",
            autoAdvance: true,
            autoAdvanced: true,
            promo2x1: true,
            minPerOrder: 1,
            maxPerOrder: 8,
            note: "2x1 automático en pares · Acceso 4:00 PM a cierre",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261103",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 3 (Puerta)",
            priceCents: 125_000,
            capacity: 80,
            available: 80,
            status: "scheduled",
            autoAdvance: false,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 8,
            note: "Se activa automáticamente al agotarse Fase 2",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20261200",
        name: "Mesa Viñedo (6 personas)",
        kind: "table",
        description:
          "Mesa reservada frente al escenario principal para 6 invitados con 2 botellas y servicio a la mesa.",
        seatsPerUnit: 6,
        activeReleaseId: "019b04a2-8c1e-7a21-b410-9f4a20261201",
        phases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261201",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261200",
            name: "Mesa Viñedo (6 personas)",
            priceCents: 1_000_000,
            capacity: 6,
            available: 4,
            status: "active",
            autoAdvance: false,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 2,
            note: "Incluye 6 accesos VIP, 2 botellas y servicio directo",
          },
        ],
      },
    ],
    promoRules: [
      {
        code: "NOCHE10",
        discountType: "percent_bps",
        discountValue: 1_000n,
        minPurchaseCents: 50_000,
        label: "10% de descuento en boletos y mesas",
      },
      {
        code: "SOLARIS500",
        discountType: "fixed_cents",
        discountValue: 50_000n,
        minPurchaseCents: 150_000,
        label: "$500.00 MXN en compras desde $1,500",
      },
    ],
  },
  "nocturna-fest-parque-bicentenario": {
    subtitle: "3 escenarios, 14 horas de electrónica e indie en la Ciudad de México",
    description:
      "La edición invernal de Nocturna Fest regresa al Parque Bicentenario con fases automáticas, Zona Comfort y Palcos elevados para grupos de 8 personas.",
    ageRestriction: "+18 con identificación oficial",
    maxTicketsPerOrder: 10,
    lineup: ["Bicep (Chroma AV)", "Peggy Gou", "Röyksopp DJ Set", "Zombies in Miami"],
    ticketTypes: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262100",
        name: "General Festival",
        kind: "general",
        description: "Acceso a los 3 escenarios durante las 14 horas del festival.",
        seatsPerUnit: 1,
        activeReleaseId: "019b04a2-8c1e-7a21-b410-9f4a20262101",
        phases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262101",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262100",
            name: "General · Fase 1",
            priceCents: 145_000,
            capacity: 150,
            available: 60,
            status: "active",
            autoAdvance: true,
            autoAdvanced: false,
            promo2x1: true,
            minPerOrder: 1,
            maxPerOrder: 8,
            note: "3 escenarios · 14 horas · 2x1 en pares",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262102",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262100",
            name: "General · Fase 2",
            priceCents: 175_000,
            capacity: 200,
            available: 200,
            status: "scheduled",
            autoAdvance: false,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 8,
            note: "Se activa al agotarse Fase 1",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262200",
        name: "Zona Comfort Pass",
        kind: "general",
        description: "Acceso rápido y terrazas con vista elevada.",
        seatsPerUnit: 1,
        activeReleaseId: "019b04a2-8c1e-7a21-b410-9f4a20262201",
        phases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262201",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262200",
            name: "Zona Comfort Pass",
            priceCents: 240_000,
            capacity: 100,
            available: 75,
            status: "active",
            autoAdvance: false,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 6,
            note: "Acceso rápido y terrazas con vista",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262300",
        name: "Palco Escenario (8 personas)",
        kind: "table",
        description: "Zona elevada frente al escenario principal con barra dedicada.",
        seatsPerUnit: 8,
        activeReleaseId: "019b04a2-8c1e-7a21-b410-9f4a20262301",
        phases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262301",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262300",
            name: "Palco Escenario (8 personas)",
            priceCents: 1_850_000,
            capacity: 5,
            available: 3,
            status: "active",
            autoAdvance: false,
            autoAdvanced: false,
            promo2x1: false,
            minPerOrder: 1,
            maxPerOrder: 2,
            note: "Zona elevada y barra dedicada",
          },
        ],
      },
    ],
    promoRules: [
      {
        code: "NOCHE10",
        discountType: "percent_bps",
        discountValue: 1_000n,
        minPurchaseCents: 100_000,
        label: "10% de descuento en Nocturna Fest",
      },
    ],
  },
};

export function resolveStorefrontEventDetail(slug: string): StorefrontEventDetail | null {
  const normalized = slug.trim().toLowerCase();
  const evIdx = STOREFRONT_EVENTS.findIndex((e) => e.slug === normalized);
  if (evIdx < 0) return null;
  const event = STOREFRONT_EVENTS[evIdx]!;

  const overlay = FLAGSHIP_OVERLAYS[event.slug];
  if (overlay) {
    return {
      event,
      subtitle: overlay.subtitle,
      description: overlay.description,
      ageRestriction: overlay.ageRestriction,
      allowMixedCart: true,
      maxTicketsPerOrder: overlay.maxTicketsPerOrder,
      lineup: overlay.lineup,
      ticketTypes: overlay.ticketTypes,
      promoRules: overlay.promoRules,
    };
  }

  const isPast = event.window === "pasado";
  const ticketTypes: StorefrontTicketType[] = event.tiers.map((tier, tierIdx) => {
    const typeId = deterministicUuid(evIdx, tierIdx, 0);
    const relId = deterministicUuid(evIdx, tierIdx, 1);
    const soldOut = isPast || tier.availability === "SoldOut";
    const capacity = tier.kind === "table" ? 6 : 120;
    const available = soldOut ? 0 : tier.availability === "LimitedAvailability" ? 4 : 48;

    return {
      id: typeId,
      name: tier.name,
      kind: tier.kind,
      description: tier.note,
      seatsPerUnit: tier.kind === "table" ? 6 : 1,
      activeReleaseId: soldOut ? null : relId,
      phases: [
        {
          id: relId,
          ticketTypeId: typeId,
          name: tier.name,
          priceCents: tier.priceCents,
          capacity,
          available,
          status: soldOut ? "sold_out" : "active",
          autoAdvance: false,
          autoAdvanced: false,
          promo2x1: !isPast && tier.kind === "general" && tierIdx === 0,
          minPerOrder: 1,
          maxPerOrder: tier.kind === "table" ? 2 : 8,
          note: tier.note,
        },
      ],
    };
  });

  return {
    event,
    subtitle: `${event.categoryLabel} en ${event.venue.name}, ${event.city}`,
    description: `${event.title} en ${event.venue.name} (${event.venue.addressLine}).`,
    ageRestriction: "+18 con identificación oficial",
    allowMixedCart: true,
    maxTicketsPerOrder: 8,
    lineup: [event.organizer.name],
    ticketTypes,
    promoRules: isPast
      ? []
      : [
          {
            code: "NOCHE10",
            discountType: "percent_bps",
            discountValue: 1_000n,
            minPurchaseCents: 30_000,
            label: "10% de descuento en boletos",
          },
        ],
  };
}

const SHORT_MONTHS_ES: Readonly<Record<string, string>> = {
  "01": "ENE",
  "02": "FEB",
  "03": "MAR",
  "04": "ABR",
  "05": "MAY",
  "06": "JUN",
  "07": "JUL",
  "08": "AGO",
  "09": "SEP",
  "10": "OCT",
  "11": "NOV",
  "12": "DIC",
};

/** Extrae mes/día sin depender de zona horaria local del navegador (cero hydration mismatch). */
export function parseDateBadgeParts(isoDate: string): { readonly month: string; readonly day: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!match) return { month: "MX", day: "01" };
  const month = SHORT_MONTHS_ES[match[2]!] ?? "MX";
  const day = String(Number.parseInt(match[3]!, 10));
  return { month, day };
}

function formatCentsDecimal(priceCents: number): string {
  const whole = Math.floor(priceCents / 100);
  const rem = Math.abs(priceCents % 100);
  return `${whole}.${String(rem).padStart(2, "0")}`;
}

/** Formatea precio de fase en MXN usando aritmética entera (sin importar el motor de comisiones). */
export function formatTierDisplayPrice(priceCents: number): string {
  if (priceCents <= 0) return "Entrada libre";
  const whole = Math.floor(priceCents / 100);
  const rem = Math.abs(priceCents % 100);
  const formattedWhole = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return rem === 0 ? `$${formattedWhole} MXN` : `$${formattedWhole}.${String(rem).padStart(2, "0")} MXN`;
}

export function buildEventDetailJsonLd(
  origin: string,
  detail: StorefrontEventDetail,
): Record<string, unknown> {
  const { event } = detail;
  const offers = detail.ticketTypes.flatMap((tt) =>
    tt.phases
      .filter((p) => p.status === "active" || p.status === "sold_out")
      .map((phase) => ({
        "@type": "Offer",
        name: phase.name,
        price: formatCentsDecimal(phase.priceCents),
        priceCurrency: "MXN",
        availability:
          phase.status === "sold_out"
            ? "https://schema.org/SoldOut"
            : phase.available <= 5
              ? "https://schema.org/LimitedAvailability"
              : "https://schema.org/InStock",
        url: `${origin}/e/${event.slug}`,
      })),
  );

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Cartelera", item: `${origin}/` },
          {
            "@type": "ListItem",
            position: 2,
            name: event.city,
            item: `${origin}/${event.citySlug}`,
          },
          {
            "@type": "ListItem",
            position: 3,
            name: event.title,
            item: `${origin}/e/${event.slug}`,
          },
        ],
      },
      {
        "@type": "Event",
        name: event.title,
        description: detail.description,
        url: `${origin}/e/${event.slug}`,
        image: [`${origin}${event.imageSrc}`],
        startDate: event.startsAt,
        endDate: event.endsAt,
        eventStatus: "https://schema.org/EventScheduled",
        eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
        location: {
          "@type": "Place",
          name: event.venue.name,
          address: {
            "@type": "PostalAddress",
            streetAddress: event.venue.addressLine,
            addressLocality: event.venue.cityLabel,
            addressRegion: event.venue.stateLabel,
            postalCode: event.venue.postalCode,
            addressCountry: event.venue.countryCode,
          },
        },
        organizer: {
          "@type": "Organization",
          name: event.organizer.name,
          url: `${origin}/o/${event.organizer.slug}`,
        },
        offers,
      },
    ],
  };
}
