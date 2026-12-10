/**
 * F1-001 — Resolver completo de taxonomía con eventos activos (usado en componente de ruta y Edge).
 */

import { ACTIVE_STOREFRONT_EVENTS, matchesWindowSlug, type StorefrontEvent } from "../../data/catalog";
import { resolveTaxonomyMeta, type ResolvedTaxonomyMeta } from "./-meta";

export interface ResolvedTaxonomy extends ResolvedTaxonomyMeta {
  readonly events: readonly StorefrontEvent[];
}

export function resolveTaxonomyPath(rawPath: string): ResolvedTaxonomy | null {
  const meta = resolveTaxonomyMeta(rawPath);
  if (!meta) return null;

  const events = ACTIVE_STOREFRONT_EVENTS.filter((ev) => {
    if (meta.city && ev.citySlug !== meta.city.slug) return false;
    if (meta.category && ev.category !== meta.category.slug) return false;
    if (meta.window && !matchesWindowSlug(ev, meta.window.slug)) return false;
    return true;
  });

  return {
    ...meta,
    events,
  };
}
