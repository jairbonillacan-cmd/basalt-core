/**
 * Generadores JSON-LD Schema.org (`Organization`, `WebSite`, `BreadcrumbList`, `ItemList`, `Event`).
 * Separado de `-resolver.ts` para no inflar el chunk raíz de TanStack Router.
 */

import { ACTIVE_STOREFRONT_EVENTS, type StorefrontEvent } from "../../data/catalog";
import type { ResolvedTaxonomy } from "./-resolver";

function formatCentsDecimal(priceCents: number): string {
  const whole = Math.floor(priceCents / 100);
  const rem = Math.abs(priceCents % 100);
  return `${whole}.${String(rem).padStart(2, "0")}`;
}

function buildEventSchemaObject(origin: string, event: StorefrontEvent): Record<string, unknown> {
  return {
    "@type": "Event",
    name: event.title,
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
    offers: event.tiers.map((tier) => ({
      "@type": "Offer",
      name: tier.name,
      price: formatCentsDecimal(tier.priceCents),
      priceCurrency: "MXN",
      availability: `https://schema.org/${tier.availability}`,
      url: `${origin}/e/${event.slug}`,
    })),
  };
}

export function buildHomeJsonLd(
  origin: string,
  events: readonly StorefrontEvent[] = ACTIVE_STOREFRONT_EVENTS,
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${origin}/#organization`,
        name: "eventos.now",
        url: origin,
        logo: `${origin}/posters/trending-forosol.webp`,
        description:
          "Plataforma mexicana de descubrimiento local y venta de boletos no custodia con transparencia de tarifas y ahorro SPEI.",
        address: {
          "@type": "PostalAddress",
          addressCountry: "MX",
        },
      },
      {
        "@type": "WebSite",
        "@id": `${origin}/#website`,
        name: "eventos.now",
        url: origin,
        publisher: { "@id": `${origin}/#organization` },
      },
      {
        "@type": "ItemList",
        name: "Próximos eventos en México",
        numberOfItems: events.length,
        itemListElement: events.map((ev, idx) => ({
          "@type": "ListItem",
          position: idx + 1,
          item: buildEventSchemaObject(origin, ev),
        })),
      },
    ],
  };
}

export function buildTaxonomyJsonLd(
  origin: string,
  resolved: ResolvedTaxonomy,
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: resolved.breadcrumbs.map((crumb, idx) => ({
          "@type": "ListItem",
          position: idx + 1,
          name: crumb.label,
          item: `${origin}${crumb.href ?? resolved.canonicalPath}`,
        })),
      },
      {
        "@type": "ItemList",
        name: resolved.h1,
        numberOfItems: resolved.events.length,
        itemListElement: resolved.events.map((ev, idx) => ({
          "@type": "ListItem",
          position: idx + 1,
          item: buildEventSchemaObject(origin, ev),
        })),
      },
    ],
  };
}
