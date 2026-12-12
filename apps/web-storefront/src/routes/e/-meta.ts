/**
 * Metadatos mínimos de eventos (<0.8 kB gzip, sin importar `catalog.ts` ni `event-pricing.ts`).
 * Usado por `routes/e/$slug.tsx` `head()` para mantener `__root__` ultraliviano.
 */

export interface EventHeadMeta {
  readonly slug: string;
  readonly title: string;
  readonly dateLabel: string;
  readonly venueName: string;
  readonly city: string;
}

const EVENT_META_BY_SLUG: Readonly<Record<string, EventHeadMeta>> = {
  "solaris-sessions-vinicola-el-marques": {
    slug: "solaris-sessions-vinicola-el-marques",
    title: "Solaris Sessions · Vinícola El Marqués",
    dateLabel: "Sáb 19 Dic · 4:00 PM",
    venueName: "Vinícola El Marqués",
    city: "Querétaro",
  },
  "nocturna-fest-parque-bicentenario": {
    slug: "nocturna-fest-parque-bicentenario",
    title: "Nocturna Fest 2027 · Parque Bicentenario",
    dateLabel: "Sáb 23 Ene · 3:00 PM",
    venueName: "Parque Bicentenario",
    city: "CDMX",
  },
  "valeria-rios-all-night-long-cholula": {
    slug: "valeria-rios-all-night-long-cholula",
    title: "Valeria Ríos · All Night Long",
    dateLabel: "Vie 18 Dic · 10:00 PM",
    venueName: "Warehouse 44 · Cholula",
    city: "Puebla",
  },
  "noche-de-vinilo-club-tokio": {
    slug: "noche-de-vinilo-club-tokio",
    title: "Noche de Vinilo · Club Tokio",
    dateLabel: "Jue 10 Dic · 9:30 PM",
    venueName: "Departamento Studio · Roma Norte",
    city: "CDMX",
  },
  "stand-up-sin-filtro-gira-norte": {
    slug: "stand-up-sin-filtro-gira-norte",
    title: "Stand-Up Sin Filtro · Gira Norte",
    dateLabel: "Vie 11 Dic · 8:30 PM",
    venueName: "Foro Tims · Barrio Antiguo",
    city: "Monterrey",
  },
  "atardecer-afro-house-terraza-americana": {
    slug: "atardecer-afro-house-terraza-americana",
    title: "Atardecer Afro-House · Terraza Americana",
    dateLabel: "Sáb 12 Dic · 5:00 PM",
    venueName: "Terraza Chapultepec",
    city: "Guadalajara",
  },
  "sesion-acustica-mezcal-de-autor": {
    slug: "sesion-acustica-mezcal-de-autor",
    title: "Sesión Acústica & Mezcal de Autor",
    dateLabel: "Sáb 12 Dic · 7:00 PM",
    venueName: "Patio San Agustín",
    city: "Oaxaca",
  },
  "ritual-selva-sunrise-set": {
    slug: "ritual-selva-sunrise-set",
    title: "Ritual Selva · Sunrise Set",
    dateLabel: "Dom 13 Dic · 6:00 PM",
    venueName: "Cenote Club · Zona Hotelera",
    city: "Cancún",
  },
  "mesa-abierta-promotores-tech-mx": {
    slug: "mesa-abierta-promotores-tech-mx",
    title: "Mesa Abierta: Promotores & Tech MX",
    dateLabel: "Mié 16 Dic · 7:30 PM",
    venueName: "Casa Versalles · Juárez",
    city: "CDMX",
  },
  "noche-de-cosecha-vinicola-otono": {
    slug: "noche-de-cosecha-vinicola-otono",
    title: "Noche de Cosecha · Edición Otoño",
    dateLabel: "Sáb 14 Nov · 5:00 PM",
    venueName: "Vinícola El Marqués",
    city: "Querétaro",
  },
  "industrial-session-08-cholula": {
    slug: "industrial-session-08-cholula",
    title: "Industrial Session 08 · Cholula",
    dateLabel: "Vie 20 Nov · 10:00 PM",
    venueName: "Warehouse 44 · Cholula",
    city: "Puebla",
  },
};

export function resolveEventHeadMeta(slug: string): EventHeadMeta | null {
  return EVENT_META_BY_SLUG[slug.trim().toLowerCase()] ?? null;
}
