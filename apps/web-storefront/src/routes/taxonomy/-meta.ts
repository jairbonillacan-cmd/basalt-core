/**
 * Metadatos ligeros de taxonomía SEO (<0.6 kB gzip, sin importar el catálogo completo de eventos).
 * Usado por `$.tsx` `head()` para no inflar el bundle raíz `__root__`.
 */

export const CANONICAL_CITIES = [
  { slug: "cdmx", label: "CDMX", fullName: "Ciudad de México", stateLabel: "CDMX" },
  { slug: "queretaro", label: "Querétaro", fullName: "Querétaro", stateLabel: "QRO" },
  { slug: "puebla", label: "Puebla", fullName: "Puebla", stateLabel: "PUE" },
  { slug: "monterrey", label: "Monterrey", fullName: "Monterrey", stateLabel: "NL" },
  { slug: "guadalajara", label: "Guadalajara", fullName: "Guadalajara", stateLabel: "JAL" },
  { slug: "oaxaca", label: "Oaxaca", fullName: "Oaxaca", stateLabel: "OAX" },
  { slug: "cancun", label: "Cancún", fullName: "Cancún", stateLabel: "Q. ROO" },
] as const;

export const CANONICAL_CATEGORIES = [
  { slug: "musica", label: "Música" },
  { slug: "festivales", label: "Festivales" },
  { slug: "comedia", label: "Comedia" },
  { slug: "experiencias", label: "Experiencias" },
  { slug: "networking", label: "Networking" },
] as const;

export const CANONICAL_WINDOWS = [
  { slug: "hoy", label: "Hoy" },
  { slug: "esta-semana", label: "Esta semana" },
  { slug: "este-mes", label: "Este mes" },
] as const;

export type CanonicalCitySlug = (typeof CANONICAL_CITIES)[number]["slug"];
export type CanonicalCategorySlug = (typeof CANONICAL_CATEGORIES)[number]["slug"];
export type CanonicalWindowSlug = (typeof CANONICAL_WINDOWS)[number]["slug"];

export interface ResolvedTaxonomyMeta {
  readonly city?: (typeof CANONICAL_CITIES)[number];
  readonly category?: (typeof CANONICAL_CATEGORIES)[number];
  readonly window?: (typeof CANONICAL_WINDOWS)[number];
  readonly canonicalPath: string;
  readonly h1: string;
  readonly title: string;
  readonly description: string;
  readonly cacheTags: readonly string[];
  readonly breadcrumbs: ReadonlyArray<{ readonly label: string; readonly href?: string }>;
}

const CITY_BY_SLUG = new Map<string, (typeof CANONICAL_CITIES)[number]>(
  CANONICAL_CITIES.map((c) => [c.slug, c]),
);
const CATEGORY_BY_SLUG = new Map<string, (typeof CANONICAL_CATEGORIES)[number]>(
  CANONICAL_CATEGORIES.map((c) => [c.slug, c]),
);
const WINDOW_BY_SLUG = new Map<string, (typeof CANONICAL_WINDOWS)[number]>(
  CANONICAL_WINDOWS.map((w) => [w.slug, w]),
);

export function resolveTaxonomyMeta(rawPath: string): ResolvedTaxonomyMeta | null {
  const segments = rawPath
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (segments.length < 1 || segments.length > 3) return null;

  let city: (typeof CANONICAL_CITIES)[number] | undefined;
  let category: (typeof CANONICAL_CATEGORIES)[number] | undefined;
  let windowItem: (typeof CANONICAL_WINDOWS)[number] | undefined;

  for (const seg of segments) {
    const matchedCity = CITY_BY_SLUG.get(seg);
    if (matchedCity) {
      if (city) return null;
      city = matchedCity;
      continue;
    }
    const matchedCat = CATEGORY_BY_SLUG.get(seg);
    if (matchedCat) {
      if (category) return null;
      category = matchedCat;
      continue;
    }
    const matchedWin = WINDOW_BY_SLUG.get(seg);
    if (matchedWin) {
      if (windowItem) return null;
      windowItem = matchedWin;
      continue;
    }
    return null;
  }

  const canonicalParts: string[] = [];
  if (city) canonicalParts.push(city.slug);
  if (category) canonicalParts.push(category.slug);
  if (windowItem) canonicalParts.push(windowItem.slug);
  const canonicalPath = `/${canonicalParts.join("/")}`;

  const breadcrumbs: Array<{ label: string; href?: string }> = [{ label: "Inicio", href: "/" }];
  const acc: string[] = [];
  if (city) {
    acc.push(city.slug);
    breadcrumbs.push({ label: city.label, href: `/${acc.join("/")}` });
  }
  if (category) {
    acc.push(category.slug);
    breadcrumbs.push({ label: category.label, href: `/${acc.join("/")}` });
  }
  if (windowItem) {
    acc.push(windowItem.slug);
    breadcrumbs.push({ label: windowItem.label, href: `/${acc.join("/")}` });
  }
  const lastCrumb = breadcrumbs[breadcrumbs.length - 1];
  if (lastCrumb) {
    breadcrumbs[breadcrumbs.length - 1] = { label: lastCrumb.label };
  }

  const subject = category ? category.label : "Eventos y shows";
  const place = city ? `en ${city.fullName}` : "en México";
  const timeSuffix = windowItem ? ` · ${windowItem.label}` : "";
  const h1 = `${subject} ${place}${timeSuffix}`;
  const title = `${h1} | eventos.now`;
  const description = `Cartelera de ${subject.toLowerCase()} ${place}${timeSuffix} en eventos.now. Boletos con precios transparentes en MXN, IVA 16% explícito y ahorro SPEI.`;

  const cacheTags = ["feed"];
  if (city) cacheTags.push(`city:${city.slug}`);
  if (category) cacheTags.push(`cat:${category.slug}`);

  return {
    ...(city ? { city } : {}),
    ...(category ? { category } : {}),
    ...(windowItem ? { window: windowItem } : {}),
    canonicalPath,
    h1,
    title,
    description,
    cacheTags,
    breadcrumbs,
  };
}
