import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { roundToMinuteIso, withRlsContext, type AnyEventosPgDb } from "../client";
import { auditLogs } from "../schema/commerce";
import {
  events,
  promoCodes,
  rpLinks,
  ticketReleases,
  ticketTypes,
  venues,
} from "../schema/events";
import { organizations } from "../schema/organizations";
import { extractExecuteRows, readStringField } from "./row-utils";

export interface PgPublicCatalogRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly categorySlug: string;
  readonly citySlug: string;
  readonly cityLabel: string;
  readonly venueName: string;
  readonly startsAtIso: string;
  readonly endsAtIso: string;
  readonly status: string;
  readonly flyerR2Key: string | null;
  readonly themeAccentLch: string | null;
  readonly trendingScore: number;
  readonly organizationId: string;
  readonly organizerSlug: string;
  readonly organizerName: string;
  readonly organizerTrustTier: string;
  readonly minPriceCents: bigint;
}

export interface PgPublicEventDetail extends PgPublicCatalogRow {
  readonly descriptionMd: string | null;
  readonly timezone: string;
  readonly ageRestriction: string | null;
  readonly feeBearer: string;
  readonly feeSplitBuyerBps: number;
  readonly maxTicketsPerOrder: number;
  readonly cashlessEnabled: boolean;
  readonly waitingRoomEnabled: boolean;
  readonly qrKeyVersion: number;
  readonly qrPublicKeyB64: string;
  readonly releases: readonly {
    readonly id: string;
    readonly ticketTypeId: string;
    readonly ticketTypeKind: string;
    readonly ticketTypeName: string;
    readonly name: string;
    readonly priceCents: bigint;
    readonly capacity: number;
    readonly soldCount: number;
    readonly heldCount: number;
    readonly minPerOrder: number;
    readonly maxPerOrder: number;
    readonly ticketsPerPurchase: number;
    readonly status: string;
  }[];
}

/**
 * Consulta pública del catálogo diseñada para `HYPERDRIVE_READ`:
 * - JAMÁS usa `NOW()` / `CURRENT_TIMESTAMP` (usa `roundToMinuteIso(nowMs)` parametrizado).
 * - Ejecuta bajo `app_runtime_role` anónimo (solo devuelve `published`/`sold_out` públicos).
 */
export async function listPublicCatalogEventsPg(
  readDb: AnyEventosPgDb,
  filters: {
    readonly citySlug?: string;
    readonly categorySlug?: string;
    readonly includePast?: boolean;
    readonly limit?: number;
    readonly nowMs?: number;
  } = {},
): Promise<readonly PgPublicCatalogRow[]> {
  const cutoffIso = roundToMinuteIso(filters.nowMs ?? Date.now());
  const cutoffDate = new Date(cutoffIso);
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);

  return withRlsContext(readDb, {}, async (tx) => {
    const conditions = [
      eq(events.isUnlisted, false),
      inArray(events.status, ["published", "sold_out"]),
    ];
    if (filters.citySlug) {
      conditions.push(eq(events.citySlug, filters.citySlug.toLowerCase()));
    }
    if (filters.categorySlug) {
      conditions.push(eq(events.categorySlug, filters.categorySlug.toLowerCase()));
    }
    if (!filters.includePast) {
      conditions.push(gte(events.endsAt, cutoffDate));
    }

    const eventRows = await tx
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        subtitle: events.subtitle,
        categorySlug: events.categorySlug,
        citySlug: events.citySlug,
        startsAt: events.startsAt,
        endsAt: events.endsAt,
        status: events.status,
        flyerR2Key: events.flyerR2Key,
        themeAccentLch: events.themeAccentLch,
        trendingScore: events.trendingScore,
        organizationId: events.organizationId,
        venueName: venues.name,
        cityLabel: venues.cityLabel,
        organizerSlug: organizations.slug,
        organizerName: organizations.displayName,
        organizerTrustTier: organizations.trustTier,
      })
      .from(events)
      .innerJoin(venues, eq(venues.id, events.venueId))
      .innerJoin(organizations, eq(organizations.id, events.organizationId))
      .where(and(...conditions))
      .orderBy(desc(events.trendingScore), asc(events.startsAt))
      .limit(limit);

    if (eventRows.length === 0) return [];

    const eventIds = eventRows.map((row) => row.id);
    const releaseRows = await tx
      .select({
        eventId: ticketReleases.eventId,
        priceCents: ticketReleases.priceCents,
        status: ticketReleases.status,
      })
      .from(ticketReleases)
      .where(inArray(ticketReleases.eventId, eventIds));

    const minPriceByEvent = new Map<string, bigint>();
    for (const rel of releaseRows) {
      if (rel.status === "paused" || rel.status === "ended") continue;
      const prev = minPriceByEvent.get(rel.eventId);
      if (prev === undefined || rel.priceCents < prev) {
        minPriceByEvent.set(rel.eventId, rel.priceCents);
      }
    }

    return eventRows.map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      subtitle: row.subtitle,
      categorySlug: row.categorySlug,
      citySlug: row.citySlug,
      cityLabel: row.cityLabel,
      venueName: row.venueName,
      startsAtIso: row.startsAt.toISOString(),
      endsAtIso: row.endsAt.toISOString(),
      status: row.status,
      flyerR2Key: row.flyerR2Key,
      themeAccentLch: row.themeAccentLch,
      trendingScore: row.trendingScore,
      organizationId: row.organizationId,
      organizerSlug: row.organizerSlug,
      organizerName: row.organizerName,
      organizerTrustTier: row.organizerTrustTier,
      minPriceCents: minPriceByEvent.get(row.id) ?? 0n,
    }));
  });
}

export async function getPublicEventBySlugPg(
  readDb: AnyEventosPgDb,
  slug: string,
): Promise<PgPublicEventDetail | null> {
  return withRlsContext(readDb, {}, async (tx) => {
    const rows = await tx
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        subtitle: events.subtitle,
        descriptionMd: events.descriptionMd,
        categorySlug: events.categorySlug,
        citySlug: events.citySlug,
        startsAt: events.startsAt,
        endsAt: events.endsAt,
        timezone: events.timezone,
        ageRestriction: events.ageRestriction,
        status: events.status,
        flyerR2Key: events.flyerR2Key,
        themeAccentLch: events.themeAccentLch,
        trendingScore: events.trendingScore,
        feeBearer: events.feeBearer,
        feeSplitBuyerBps: events.feeSplitBuyerBps,
        maxTicketsPerOrder: events.maxTicketsPerOrder,
        cashlessEnabled: events.cashlessEnabled,
        waitingRoomEnabled: events.waitingRoomEnabled,
        qrKeyVersion: events.qrKeyVersion,
        qrPublicKeyB64: events.qrPublicKeyB64,
        organizationId: events.organizationId,
        venueName: venues.name,
        cityLabel: venues.cityLabel,
        organizerSlug: organizations.slug,
        organizerName: organizations.displayName,
        organizerTrustTier: organizations.trustTier,
      })
      .from(events)
      .innerJoin(venues, eq(venues.id, events.venueId))
      .innerJoin(organizations, eq(organizations.id, events.organizationId))
      .where(eq(events.slug, slug.toLowerCase()))
      .limit(1);

    const row = rows[0];
    if (!row) return null;

    const releases = await tx
      .select({
        id: ticketReleases.id,
        ticketTypeId: ticketReleases.ticketTypeId,
        ticketTypeKind: ticketTypes.kind,
        ticketTypeName: ticketTypes.name,
        name: ticketReleases.name,
        priceCents: ticketReleases.priceCents,
        capacity: ticketReleases.capacity,
        soldCount: ticketReleases.soldCount,
        heldCount: ticketReleases.heldCount,
        minPerOrder: ticketReleases.minPerOrder,
        maxPerOrder: ticketReleases.maxPerOrder,
        ticketsPerPurchase: ticketReleases.ticketsPerPurchase,
        status: ticketReleases.status,
      })
      .from(ticketReleases)
      .innerJoin(ticketTypes, eq(ticketTypes.id, ticketReleases.ticketTypeId))
      .where(eq(ticketReleases.eventId, row.id))
      .orderBy(asc(ticketTypes.sortOrder), asc(ticketReleases.sortOrder));

    let minPrice = 0n;
    for (const rel of releases) {
      if (minPrice === 0n || rel.priceCents < minPrice) {
        minPrice = rel.priceCents;
      }
    }

    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      subtitle: row.subtitle,
      descriptionMd: row.descriptionMd,
      categorySlug: row.categorySlug,
      citySlug: row.citySlug,
      cityLabel: row.cityLabel,
      venueName: row.venueName,
      startsAtIso: row.startsAt.toISOString(),
      endsAtIso: row.endsAt.toISOString(),
      timezone: row.timezone,
      ageRestriction: row.ageRestriction,
      status: row.status,
      flyerR2Key: row.flyerR2Key,
      themeAccentLch: row.themeAccentLch,
      trendingScore: row.trendingScore,
      feeBearer: row.feeBearer,
      feeSplitBuyerBps: row.feeSplitBuyerBps,
      maxTicketsPerOrder: row.maxTicketsPerOrder,
      cashlessEnabled: row.cashlessEnabled,
      waitingRoomEnabled: row.waitingRoomEnabled,
      qrKeyVersion: row.qrKeyVersion,
      qrPublicKeyB64: row.qrPublicKeyB64,
      organizationId: row.organizationId,
      organizerSlug: row.organizerSlug,
      organizerName: row.organizerName,
      organizerTrustTier: row.organizerTrustTier,
      minPriceCents: minPrice,
      releases,
    };
  });
}

export async function createVenuePg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly name: string;
    readonly citySlug: string;
    readonly cityLabel: string;
    readonly addressLine: string;
  },
): Promise<{ readonly id: string }> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(venues).values({
      id: input.id,
      organizationId: ctx.orgId,
      name: input.name,
      citySlug: input.citySlug.toLowerCase(),
      cityLabel: input.cityLabel,
      addressLine: input.addressLine,
    });
    return { id: input.id };
  });
}

export async function createEventWithCatalogPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly eventId: string;
    readonly venueId: string;
    readonly slug: string;
    readonly title: string;
    readonly subtitle?: string | null;
    readonly categorySlug: string;
    readonly citySlug: string;
    readonly startsAt: Date;
    readonly endsAt: Date;
    readonly status: "draft" | "published";
    readonly qrPublicKeyB64: string;
    readonly qrPrivateKeyEnc: Uint8Array;
    readonly auditLogId: string;
    readonly ticketTypes: readonly {
      readonly id: string;
      readonly kind: "general" | "seated" | "table" | "cortesia" | "addon";
      readonly name: string;
      readonly releases: readonly {
        readonly id: string;
        readonly name: string;
        readonly priceCents: bigint;
        readonly capacity: number;
      }[];
    }[];
  },
): Promise<{ readonly eventId: string }> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(events).values({
      id: input.eventId,
      organizationId: ctx.orgId,
      venueId: input.venueId,
      slug: input.slug.toLowerCase(),
      title: input.title,
      subtitle: input.subtitle ?? null,
      categorySlug: input.categorySlug,
      citySlug: input.citySlug.toLowerCase(),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      status: input.status,
      publishedAt: input.status === "published" ? new Date() : null,
      qrPublicKeyB64: input.qrPublicKeyB64,
      qrPrivateKeyEnc: input.qrPrivateKeyEnc,
    });

    for (let tIdx = 0; tIdx < input.ticketTypes.length; tIdx += 1) {
      const tt = input.ticketTypes[tIdx];
      if (!tt) continue;
      await tx.insert(ticketTypes).values({
        id: tt.id,
        eventId: input.eventId,
        organizationId: ctx.orgId,
        kind: tt.kind,
        name: tt.name,
        sortOrder: tIdx,
      });

      for (let rIdx = 0; rIdx < tt.releases.length; rIdx += 1) {
        const rel = tt.releases[rIdx];
        if (!rel) continue;
        await tx.insert(ticketReleases).values({
          id: rel.id,
          ticketTypeId: tt.id,
          eventId: input.eventId,
          organizationId: ctx.orgId,
          name: rel.name,
          priceCents: rel.priceCents,
          capacity: rel.capacity,
          sortOrder: rIdx,
        });
      }
    }

    await tx.insert(auditLogs).values({
      id: input.auditLogId,
      organizationId: ctx.orgId,
      actorUserId: ctx.userId,
      action: "event.created",
      entityType: "event",
      entityId: input.eventId,
      diffJson: { slug: input.slug, title: input.title, status: input.status },
    });

    return { eventId: input.eventId };
  });
}

export async function updateEventStatusPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly eventId: string;
    readonly title: string;
    readonly status: "draft" | "published" | "sold_out" | "cancelled" | "past";
    readonly tiers?: readonly {
      readonly id: string;
      readonly name: string;
      readonly priceCents: bigint;
      readonly capacity: number;
      readonly status?: "scheduled" | "active" | "sold_out" | "paused" | "ended";
    }[];
  },
): Promise<boolean> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const updated = await tx
      .update(events)
      .set({
        title: input.title,
        status: input.status,
        ...(input.status === "published" ? { publishedAt: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(events.id, input.eventId), eq(events.organizationId, ctx.orgId)))
      .returning({ id: events.id });
    if (updated.length === 0) return false;

    if (input.tiers) {
      for (const tier of input.tiers) {
        await tx
          .update(ticketReleases)
          .set({
            name: tier.name,
            priceCents: tier.priceCents,
            capacity: Math.max(1, tier.capacity),
            ...(tier.status ? { status: tier.status } : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(ticketReleases.id, tier.id),
              eq(ticketReleases.eventId, input.eventId),
              eq(ticketReleases.organizationId, ctx.orgId),
            ),
          );
      }
    }
    return true;
  });
}

export async function listOrgEventsPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
): Promise<
  readonly {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly status: string;
    readonly citySlug: string;
    readonly startsAtIso: string;
    readonly endsAtIso: string;
  }[]
> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const rows = await tx
      .select({
        id: events.id,
        slug: events.slug,
        title: events.title,
        status: events.status,
        citySlug: events.citySlug,
        startsAt: events.startsAt,
        endsAt: events.endsAt,
      })
      .from(events)
      .where(eq(events.organizationId, ctx.orgId))
      .orderBy(desc(events.createdAt));

    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      title: r.title,
      status: r.status,
      citySlug: r.citySlug,
      startsAtIso: r.startsAt.toISOString(),
      endsAtIso: r.endsAt.toISOString(),
    }));
  });
}

export async function createRpLinkPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly eventId: string;
    readonly code: string;
    readonly displayName: string;
    readonly commissionBps: number;
    readonly commissionFixedCents: bigint;
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(rpLinks).values({
      id: input.id,
      eventId: input.eventId,
      organizationId: ctx.orgId,
      code: input.code.toLowerCase(),
      displayName: input.displayName,
      commissionBps: input.commissionBps,
      commissionFixedCents: input.commissionFixedCents,
    });
  });
}

export async function getActiveRpLinkByCodePg(
  readDb: AnyEventosPgDb,
  code: string,
): Promise<{
  readonly id: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly organizationSlug: string;
  readonly eventSlug: string | null;
  readonly code: string;
  readonly displayName: string;
} | null> {
  return withRlsContext(readDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT id, event_id, organization_id, code, display_name
      FROM app_private.resolve_public_rp_code(${code})
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return null;
    const eventId = readStringField(row, "event_id");
    const organizationId = readStringField(row, "organization_id");

    const orgRows = await tx
      .select({ slug: organizations.slug })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    const eventRows = await tx
      .select({ slug: events.slug })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);

    return {
      id: readStringField(row, "id"),
      eventId,
      organizationId,
      organizationSlug: orgRows[0]?.slug ?? "",
      eventSlug: eventRows[0]?.slug ?? null,
      code: readStringField(row, "code"),
      displayName: readStringField(row, "display_name"),
    };
  });
}

export async function createPromoCodePg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly eventId: string;
    readonly code: string;
    readonly discountType: "percent_bps" | "fixed_cents" | "unlock_only";
    readonly discountValue: bigint;
    readonly maxRedemptions?: number | null;
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(promoCodes).values({
      id: input.id,
      eventId: input.eventId,
      organizationId: ctx.orgId,
      code: input.code.toUpperCase(),
      discountType: input.discountType,
      discountValue: input.discountValue,
      maxRedemptions: input.maxRedemptions ?? null,
    });
  });
}

export async function listAuditLogsByOrgPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  limit = 50,
  beforeIso?: string,
): Promise<
  readonly {
    readonly id: string;
    readonly action: string;
    readonly entityType: string;
    readonly entityId: string | null;
    readonly actorUserId: string | null;
    readonly diffJson: Record<string, unknown> | null;
    readonly createdAtIso: string;
  }[]
> {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  return withRlsContext(writeDb, ctx, async (tx) => {
    const conds = [eq(auditLogs.organizationId, ctx.orgId)];
    if (beforeIso) {
      conds.push(lte(auditLogs.createdAt, new Date(beforeIso)));
    }
    const rows = await tx
      .select({
        id: auditLogs.id,
        action: auditLogs.action,
        entityType: auditLogs.entityType,
        entityId: auditLogs.entityId,
        actorUserId: auditLogs.actorUserId,
        diffJson: auditLogs.diffJson,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(and(...conds))
      .orderBy(desc(auditLogs.createdAt))
      .limit(safeLimit);

    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      actorUserId: r.actorUserId,
      diffJson: r.diffJson,
      createdAtIso: r.createdAt.toISOString(),
    }));
  });
}
