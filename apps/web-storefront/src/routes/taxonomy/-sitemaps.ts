/**
 * F1-001 — Generador Edge de Sitemaps Particionados XML y robots.txt (server-only).
 * Cumple ADR-008 §3.2: solo incluye rutas de taxonomía con >=1 evento activo (cero thin-content).
 */

import {
  ACTIVE_STOREFRONT_EVENTS,
  CANONICAL_CATEGORIES,
  CANONICAL_CITIES,
  CANONICAL_WINDOWS,
  matchesWindowSlug,
  type CanonicalCategorySlug,
  type CanonicalCitySlug,
  type CanonicalWindowSlug,
} from "../../data/catalog";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildUrlSetXml(
  origin: string,
  entries: ReadonlyArray<{ path: string; lastmod: string; changefreq?: string; priority?: string }>,
): string {
  const rows = entries
    .map(
      (e) =>
        `  <url>\n    <loc>${escapeXml(`${origin}${e.path}`)}</loc>\n    <lastmod>${escapeXml(e.lastmod)}</lastmod>${
          e.changefreq ? `\n    <changefreq>${e.changefreq}</changefreq>` : ""
        }${e.priority ? `\n    <priority>${e.priority}</priority>` : ""}\n  </url>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>\n`;
}

export function collectNonEmptyTaxonomyPaths(): ReadonlyArray<{
  readonly path: string;
  readonly eventCount: number;
}> {
  const results: Array<{ path: string; eventCount: number }> = [];
  const citySlugs: readonly CanonicalCitySlug[] = CANONICAL_CITIES.map((c) => c.slug);
  const catSlugs: readonly CanonicalCategorySlug[] = CANONICAL_CATEGORIES.map((c) => c.slug);
  const winSlugs: readonly CanonicalWindowSlug[] = CANONICAL_WINDOWS.map((w) => w.slug);

  const countFor = (c?: CanonicalCitySlug, k?: CanonicalCategorySlug, w?: CanonicalWindowSlug) =>
    ACTIVE_STOREFRONT_EVENTS.filter((ev) => {
      if (c && ev.citySlug !== c) return false;
      if (k && ev.category !== k) return false;
      if (w && !matchesWindowSlug(ev, w)) return false;
      return true;
    }).length;

  for (const c of citySlugs) {
    const n = countFor(c);
    if (n > 0) results.push({ path: `/${c}`, eventCount: n });
  }
  for (const k of catSlugs) {
    const n = countFor(undefined, k);
    if (n > 0) results.push({ path: `/${k}`, eventCount: n });
  }
  for (const w of winSlugs) {
    const n = countFor(undefined, undefined, w);
    if (n > 0) results.push({ path: `/${w}`, eventCount: n });
  }
  for (const c of citySlugs) {
    for (const k of catSlugs) {
      const n = countFor(c, k);
      if (n > 0) results.push({ path: `/${c}/${k}`, eventCount: n });
    }
    for (const w of winSlugs) {
      const n = countFor(c, undefined, w);
      if (n > 0) results.push({ path: `/${c}/${w}`, eventCount: n });
    }
  }
  for (const k of catSlugs) {
    for (const w of winSlugs) {
      const n = countFor(undefined, k, w);
      if (n > 0) results.push({ path: `/${k}/${w}`, eventCount: n });
    }
  }
  for (const c of citySlugs) {
    for (const k of catSlugs) {
      for (const w of winSlugs) {
        const n = countFor(c, k, w);
        if (n > 0) results.push({ path: `/${c}/${k}/${w}`, eventCount: n });
      }
    }
  }
  return results;
}

export function buildSitemapResponse(
  pathname: string,
  origin: string,
): {
  readonly contentType: string;
  readonly body: string;
  readonly cacheTags: readonly string[];
} | null {
  const lastmod = "2026-12-09";

  if (pathname === "/robots.txt") {
    return {
      contentType: "text/plain; charset=utf-8",
      cacheTags: ["static"],
      body: [
        "User-agent: *",
        "Allow: /",
        "Disallow: /api/",
        "Disallow: /_internal/",
        "Disallow: /tickets",
        "Disallow: /login",
        `Sitemap: ${origin}/sitemap-index.xml`,
        "",
      ].join("\n"),
    };
  }

  if (pathname === "/sitemap-index.xml") {
    const parts = [
      "/sitemaps/static.xml",
      "/sitemaps/taxonomy.xml",
      "/sitemaps/organizers.xml",
      "/sitemaps/events-1.xml",
    ];
    const items = parts
      .map(
        (p) =>
          `  <sitemap>\n    <loc>${escapeXml(`${origin}${p}`)}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </sitemap>`,
      )
      .join("\n");
    return {
      contentType: "application/xml; charset=utf-8",
      cacheTags: ["sitemap", "feed"],
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</sitemapindex>\n`,
    };
  }

  if (pathname === "/sitemaps/static.xml") {
    return {
      contentType: "application/xml; charset=utf-8",
      cacheTags: ["sitemap", "static"],
      body: buildUrlSetXml(origin, [
        { path: "/", lastmod, changefreq: "hourly", priority: "1.0" },
        { path: "/fees", lastmod, changefreq: "weekly", priority: "0.8" },
      ]),
    };
  }

  if (pathname === "/sitemaps/taxonomy.xml") {
    const paths = collectNonEmptyTaxonomyPaths();
    return {
      contentType: "application/xml; charset=utf-8",
      cacheTags: ["sitemap", "feed"],
      body: buildUrlSetXml(
        origin,
        paths.map((p) => ({
          path: p.path,
          lastmod,
          changefreq: "daily",
          priority: "0.7",
        })),
      ),
    };
  }

  if (pathname === "/sitemaps/organizers.xml") {
    const seen = new Set<string>();
    const orgEntries: Array<{ path: string; lastmod: string; changefreq: string; priority: string }> =
      [];
    for (const ev of ACTIVE_STOREFRONT_EVENTS) {
      if (!seen.has(ev.organizer.slug)) {
        seen.add(ev.organizer.slug);
        orgEntries.push({
          path: `/o/${ev.organizer.slug}`,
          lastmod,
          changefreq: "weekly",
          priority: "0.6",
        });
      }
    }
    return {
      contentType: "application/xml; charset=utf-8",
      cacheTags: ["sitemap", "feed"],
      body: buildUrlSetXml(origin, orgEntries),
    };
  }

  if (pathname === "/sitemaps/events-1.xml") {
    return {
      contentType: "application/xml; charset=utf-8",
      cacheTags: ["sitemap", "feed"],
      body: buildUrlSetXml(
        origin,
        ACTIVE_STOREFRONT_EVENTS.map((ev) => ({
          path: `/e/${ev.slug}`,
          lastmod,
          changefreq: "hourly",
          priority: "0.9",
        })),
      ),
    };
  }

  return null;
}
