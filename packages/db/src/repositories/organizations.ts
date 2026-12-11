import { and, eq, sql } from "drizzle-orm";
import { withRlsContext, type AnyEventosPgDb } from "../client";
import { customDomains, organizationMembers, organizations, paymentAccounts } from "../schema/organizations";
import { extractExecuteRows, readStringField } from "./row-utils";

export interface PgOrganizationPublicDto {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly bio: string | null;
  readonly logoR2Key: string | null;
  readonly instagramHandle: string | null;
  readonly websiteUrl: string | null;
  readonly supportWhatsapp: string | null;
  readonly trustTier: string;
  readonly kycStatus: string;
  readonly openSalesLimitCents: bigint;
  readonly defaultCurrency: string;
  readonly createdAtIso: string;
}

export interface PgMembershipRecord {
  readonly membershipId: string;
  readonly organizationId: string;
  readonly organizationSlug: string;
  readonly organizationDisplayName: string;
  readonly trustTier: string;
  readonly role: string;
}

export async function createOrganizationWithOwnerPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly userId: string;
    readonly organizationId: string;
    readonly memberId: string;
    readonly slug: string;
    readonly displayName: string;
  },
): Promise<{ readonly organizationId: string }> {
  return withRlsContext(writeDb, { userId: input.userId, orgId: input.organizationId }, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.create_organization_with_owner(
        ${input.organizationId}::uuid,
        ${input.slug},
        ${input.displayName},
        ${input.memberId}::uuid
      ) AS organization_id
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) {
      throw new Error("create_organization_with_owner returned no rows.");
    }
    return { organizationId: readStringField(row, "organization_id") };
  });
}

export async function getOrganizationBySlugPg(
  readDb: AnyEventosPgDb,
  slug: string,
): Promise<PgOrganizationPublicDto | null> {
  return withRlsContext(readDb, {}, async (tx) => {
    const rows = await tx
      .select({
        id: organizations.id,
        slug: organizations.slug,
        displayName: organizations.displayName,
        bio: organizations.bio,
        logoR2Key: organizations.logoR2Key,
        instagramHandle: organizations.instagramHandle,
        websiteUrl: organizations.websiteUrl,
        supportWhatsapp: organizations.supportWhatsapp,
        trustTier: organizations.trustTier,
        kycStatus: organizations.kycStatus,
        openSalesLimitCents: organizations.openSalesLimitCents,
        defaultCurrency: organizations.defaultCurrency,
        createdAt: organizations.createdAt,
      })
      .from(organizations)
      .where(eq(organizations.slug, slug.toLowerCase()))
      .limit(1);

    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      displayName: row.displayName,
      bio: row.bio,
      logoR2Key: row.logoR2Key,
      instagramHandle: row.instagramHandle,
      websiteUrl: row.websiteUrl,
      supportWhatsapp: row.supportWhatsapp,
      trustTier: row.trustTier,
      kycStatus: row.kycStatus,
      openSalesLimitCents: row.openSalesLimitCents,
      defaultCurrency: row.defaultCurrency.trim(),
      createdAtIso: row.createdAt.toISOString(),
    };
  });
}

export async function listUserMembershipsPg(
  writeDb: AnyEventosPgDb,
  userId: string,
): Promise<readonly PgMembershipRecord[]> {
  return withRlsContext(writeDb, { userId }, async (tx) => {
    const rows = await tx
      .select({
        membershipId: organizationMembers.id,
        organizationId: organizations.id,
        organizationSlug: organizations.slug,
        organizationDisplayName: organizations.displayName,
        trustTier: organizations.trustTier,
        role: organizationMembers.role,
      })
      .from(organizationMembers)
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .where(eq(organizationMembers.userId, userId));

    return rows;
  });
}

export async function upsertPaymentAccountPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly provider: "stripe_connect" | "mercadopago";
    readonly externalAccountId: string;
    readonly oauthTokensEnc?: Uint8Array | null;
    readonly chargesEnabled: boolean;
    readonly payoutsEnabled: boolean;
    readonly speiEnabled: boolean;
    readonly metadataJson?: Record<string, unknown>;
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx
      .insert(paymentAccounts)
      .values({
        id: input.id,
        organizationId: ctx.orgId,
        provider: input.provider,
        externalAccountId: input.externalAccountId,
        oauthTokensEnc: input.oauthTokensEnc ?? null,
        chargesEnabled: input.chargesEnabled,
        payoutsEnabled: input.payoutsEnabled,
        speiEnabled: input.speiEnabled,
        metadataJson: input.metadataJson ?? {},
      })
      .onConflictDoUpdate({
        target: [paymentAccounts.organizationId, paymentAccounts.provider],
        set: {
          externalAccountId: input.externalAccountId,
          oauthTokensEnc: input.oauthTokensEnc ?? null,
          chargesEnabled: input.chargesEnabled,
          payoutsEnabled: input.payoutsEnabled,
          speiEnabled: input.speiEnabled,
          metadataJson: input.metadataJson ?? {},
          updatedAt: new Date(),
        },
      });
  });
}

export async function deletePaymentAccountPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  provider: "stripe_connect" | "mercadopago",
): Promise<boolean> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const deleted = await tx
      .delete(paymentAccounts)
      .where(
        and(
          eq(paymentAccounts.organizationId, ctx.orgId),
          eq(paymentAccounts.provider, provider),
        ),
      )
      .returning({ id: paymentAccounts.id });
    return deleted.length > 0;
  });
}

export async function listPaymentAccountsByOrgPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
): Promise<
  readonly {
    readonly id: string;
    readonly provider: string;
    readonly externalAccountId: string;
    readonly chargesEnabled: boolean;
    readonly payoutsEnabled: boolean;
    readonly speiEnabled: boolean;
    readonly updatedAtIso: string;
  }[]
> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const rows = await tx
      .select({
        id: paymentAccounts.id,
        provider: paymentAccounts.provider,
        externalAccountId: paymentAccounts.externalAccountId,
        chargesEnabled: paymentAccounts.chargesEnabled,
        payoutsEnabled: paymentAccounts.payoutsEnabled,
        speiEnabled: paymentAccounts.speiEnabled,
        updatedAt: paymentAccounts.updatedAt,
      })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.organizationId, ctx.orgId));

    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      externalAccountId: r.externalAccountId,
      chargesEnabled: r.chargesEnabled,
      payoutsEnabled: r.payoutsEnabled,
      speiEnabled: r.speiEnabled,
      updatedAtIso: r.updatedAt.toISOString(),
    }));
  });
}

export async function registerCustomDomainPg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  input: {
    readonly id: string;
    readonly hostname: string;
    readonly cfCustomHostId?: string | null;
  },
): Promise<void> {
  await withRlsContext(writeDb, ctx, async (tx) => {
    await tx.insert(customDomains).values({
      id: input.id,
      organizationId: ctx.orgId,
      hostname: input.hostname.toLowerCase(),
      cfCustomHostId: input.cfCustomHostId ?? null,
      sslStatus: "pending",
    });
  });
}

export async function updateOrganizationProfilePg(
  writeDb: AnyEventosPgDb,
  ctx: { readonly userId: string; readonly orgId: string },
  patch: {
    readonly displayName?: string;
    readonly legalName?: string | null;
    readonly rfc?: string | null;
    readonly taxRegimeCode?: string | null;
    readonly bio?: string | null;
    readonly supportWhatsapp?: string | null;
  },
): Promise<boolean> {
  return withRlsContext(writeDb, ctx, async (tx) => {
    const updated = await tx
      .update(organizations)
      .set({
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.legalName !== undefined ? { legalName: patch.legalName } : {}),
        ...(patch.rfc !== undefined ? { rfc: patch.rfc } : {}),
        ...(patch.taxRegimeCode !== undefined ? { taxRegimeCode: patch.taxRegimeCode } : {}),
        ...(patch.bio !== undefined ? { bio: patch.bio } : {}),
        ...(patch.supportWhatsapp !== undefined ? { supportWhatsapp: patch.supportWhatsapp } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(organizations.id, ctx.orgId)))
      .returning({ id: organizations.id });
    return updated.length > 0;
  });
}
