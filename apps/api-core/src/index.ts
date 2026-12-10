/**
 * Golden Path GP-2 — `apps/api-core` (Hono + `@eventos/ticketing-domain` + Service Binding RPC).
 * Cumple ADR-001, ADR-005, ADR-010 y api-contracts.md.
 * Integración cross-slice completa: Auth <-> Orgs/Onboarding <-> Holds <-> Checkout <-> Webhooks
 * <-> RPS <-> Studio Events <-> Studio Finance <-> Staff Door <-> Catalog/Search/OG.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  MoneyDomainError,
  ZERO_CENTS,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  encodeBase64Url,
  feeSimulateRequestSchema,
  formatMxnCents,
  generateUuidV7,
  isValidUuid,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  createAuthRoutes,
  createAuthService,
  createMeSummaryHandler,
  createWellKnownWebAuthnHandler,
} from "./auth";
import type { AuthService } from "./auth/service";
import type { TrustTier } from "./auth/types";
import { InMemoryTurnstileReplayStore } from "./middleware/turnstile";
import { createAiCopilotRoutes } from "./features/ai-copilot";
import {
  buildTaxonomyManifest,
  createCatalogRoutes,
  purgeCatalogCacheTags,
  queryCatalog,
  removeCatalogEvent,
  upsertCatalogEvent,
  type CatalogEventDto,
  type CatalogResponseDto,
  type TaxonomyManifestDto,
} from "./routes/v1/catalog";
import {
  createCheckoutRoutes,
  createCheckoutStore,
  type CheckoutStore,
  type OrderDisputedEvent,
  type OrderPaidEvent,
  type OrderRefundedEvent,
} from "./routes/v1/checkout";
import { createCrmRoutes, createCrmStore, type CrmStore } from "./routes/v1/crm";
import {
  createCustomDomainsStore,
  createDomainsRoutes,
  type CustomDomainsStore,
} from "./routes/v1/domains";
import {
  createHoldsRoutes,
  type EventCatalogDefinition,
  type HoldsRuntimeController,
} from "./routes/v1/holds";
import { createOgRoutes } from "./routes/v1/og";
import {
  createOnboardingStore,
  createOrgsOnboardingRoutes,
  type OnboardingOrganizationRecord,
  type OnboardingStore,
} from "./routes/v1/orgs-onboarding";
import {
  createRpsRoutes,
  createRpsStore,
  resolveRpOrderAttribution,
  type RpsStore,
} from "./routes/v1/rps";
import {
  createSearchRoutes,
  searchCatalogEvents,
  type SearchQueryInput,
  type SearchResponseDto,
} from "./routes/v1/search";
import {
  createSeatLocksRoutes,
  createSeatLocksStore,
  type SeatLocksStore,
} from "./routes/v1/seat-locks";
import { createStaffRoutes, createStaffStore, type StaffStore } from "./routes/v1/staff";
import {
  createStudioEventsRoutes,
  createStudioEventsStore,
  type StudioEventRecord,
  type StudioEventsStore,
} from "./routes/v1/studio-events";
import {
  createStudioFinanceRoutes,
  createStudioFinanceStore,
  type FinanceTicketRecord,
  type StudioFinanceStore,
} from "./routes/v1/studio-finance";
import {
  createWaitlistResaleRoutes,
  createWaitlistResaleStore,
  type WaitlistResaleStore,
} from "./routes/v1/waitlist-resale";
import { createWalletsRoutes, createWalletsStore, type WalletsStore } from "./routes/v1/wallets";
import { createWebhookRoutes } from "./routes/webhooks";

type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

export interface FeeBreakdownDto {
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly netTicketCents: number;
  readonly platformFeeCents: number;
  readonly platformVatCents: number;
  readonly gatewayFeeCents: number;
  readonly gatewayVatCents: number;
  readonly totalFeesCents: number;
  readonly buyerTotalCents: number;
  readonly organizerNetCents: number;
  readonly applicationFeeCents: number;
  readonly speiSavingsCents: number;
  readonly formatted: {
    readonly subtotal: string;
    readonly buyerTotal: string;
    readonly organizerNet: string;
    readonly speiSavings: string;
  };
}

function errorResponse(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: c.get("requestId"),
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

const ALLOWED_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const ALLOWED_PROD_ORIGINS = new Set(["https://eventos.now", "https://studio.eventos.now"]);
const DEFAULT_STAFF_PUBLIC_KEY_B64URL = encodeBase64Url(
  new Uint8Array([
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ...new Uint8Array(32).fill(0x11),
  ]),
);

function resolveEnvironmentName(env: Env | undefined): string {
  if (!env) return "production";
  const raw: unknown = Reflect.get(env, "ENVIRONMENT");
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : "production";
}

function resolveCorsOrigin(origin: string | undefined, envName: string): string | null {
  if (!origin) return null;
  if (ALLOWED_PROD_ORIGINS.has(origin)) return origin;
  const isLocalDev = envName === "development" || envName === "test";
  if (isLocalDev && ALLOWED_DEV_ORIGIN_RE.test(origin)) return origin;
  return null;
}

function maskEmailForStudio(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0) return "***";
  return `${trimmed[0]}***${trimmed.slice(atIdx)}`;
}

function randomQrNonceB64Url(): string {
  const bytes = new Uint8Array(new ArrayBuffer(8));
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function mapTrustTierToNumeric(tier: TrustTier): 1 | 2 | 3 {
  if (tier === "tier_3") return 3;
  if (tier === "tier_2") return 2;
  return 1;
}

function mapNumericToTrustTier(tier: 1 | 2 | 3): TrustTier {
  if (tier === 3) return "tier_3";
  if (tier === 2) return "tier_2";
  return "tier_1";
}

function toCatalogCitySlug(raw: string): CatalogEventDto["citySlug"] {
  const normalized = raw.trim().toLowerCase();
  const allowed: ReadonlySet<string> = new Set([
    "cdmx",
    "queretaro",
    "puebla",
    "monterrey",
    "guadalajara",
    "oaxaca",
    "cancun",
    "tulum",
    "merida",
    "playa-del-carmen",
    "tijuana",
  ]);
  return (allowed.has(normalized) ? normalized : "cdmx") as CatalogEventDto["citySlug"];
}

function toCatalogCategorySlug(raw: string): CatalogEventDto["categorySlug"] {
  const normalized = raw.trim().toLowerCase();
  const allowed: ReadonlySet<string> = new Set([
    "musica",
    "festivales",
    "comedia",
    "experiencias",
    "networking",
    "teatro",
    "congresos",
  ]);
  return (allowed.has(normalized) ? normalized : "musica") as CatalogEventDto["categorySlug"];
}

function studioEventToHoldsDefinition(
  event: StudioEventRecord,
  org: { readonly id: string; readonly slug: string; readonly displayName: string; readonly trustTier: TrustTier },
): EventCatalogDefinition {
  const statusMap: Record<StudioEventRecord["status"], EventCatalogDefinition["status"]> = {
    published: "published",
    draft: "cancelled",
    paused: "cancelled",
    ended: "past",
  };
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    subtitle: event.description.slice(0, 120) || event.venueName,
    description: event.description || event.title,
    startsAt: event.startsAt,
    endsAt: event.startsAt,
    timezone: event.timezone,
    dateLabel: event.startsAt.slice(0, 16).replace("T", " · "),
    ageRestriction: "+18 con identificación oficial",
    venue: {
      name: event.venueName,
      addressLine: event.venueName,
      cityLabel: event.city,
      stateLabel: "MX",
      postalCode: "00000",
      countryCode: "MX",
    },
    citySlug: event.city,
    cityLabel: event.city,
    categorySlug: event.category,
    categoryLabel: event.category,
    organizer: {
      id: org.id,
      slug: org.slug,
      name: org.displayName,
      trustTier: mapTrustTierToNumeric(org.trustTier),
    },
    status: statusMap[event.status],
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: event.title,
    accentColor: "#00C853",
    currency: "MXN",
    allowMixedCart: event.allowMixedCart,
    maxTicketsPerOrder: 10,
    feeBearer: "buyer",
    lineup: [org.displayName],
    ticketTypes: event.tiers.map((tier) => ({
      id: tier.id,
      name: tier.name,
      kind: tier.kind === "table" ? "table" : tier.kind === "seated" ? "seated" : tier.kind === "cortesia" ? "cortesia" : tier.kind === "addon" ? "addon" : "general",
      description: tier.name,
      seatsPerUnit: tier.kind === "table" ? 6 : 1,
      sortOrder: tier.sortOrder,
      releases: [
        {
          id: tier.id,
          ticketTypeId: tier.id,
          name: tier.name,
          priceCents: toSafeNumber(tier.priceCents),
          capacity: tier.capacity,
          initialSoldCount: tier.soldCount + tier.courtesiesCount,
          minPerOrder: 1,
          maxPerOrder: tier.kind === "table" ? 2 : 8,
          sortOrder: 0,
          autoAdvance: tier.autoAdvance,
          promo2x1: tier.twoForOne,
          startsAt: null,
          endsAt: null,
          ...(tier.status === "paused" ? { manualStatus: "paused" as const } : {}),
          note: tier.name,
        },
      ],
    })),
    promoCodes: [],
  };
}

function studioEventToCatalogDto(
  event: StudioEventRecord,
  org: { readonly id: string; readonly slug: string; readonly displayName: string; readonly trustTier: TrustTier },
): CatalogEventDto {
  const minPrice = event.tiers.reduce(
    (min, t) => (toSafeNumber(t.priceCents) < min ? toSafeNumber(t.priceCents) : min),
    event.tiers[0] ? toSafeNumber(event.tiers[0].priceCents) : 0,
  );
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    startsAt: event.startsAt,
    endsAt: event.startsAt,
    timezone: event.timezone,
    dateLabel: event.startsAt.slice(0, 16).replace("T", " · "),
    venue: {
      name: event.venueName,
      addressLine: event.venueName,
      cityLabel: event.city,
      stateLabel: "MX",
      postalCode: "00000",
      countryCode: "MX",
    },
    citySlug: toCatalogCitySlug(event.city),
    cityLabel: event.city,
    categorySlug: toCatalogCategorySlug(event.category),
    categoryLabel: event.category,
    windowSlug: "este-mes",
    organizer: {
      id: org.id,
      slug: org.slug,
      name: org.displayName,
      trustTier: mapTrustTierToNumeric(org.trustTier),
    },
    status: event.status === "ended" ? "past" : "published",
    trending: false,
    trendingScore: 50,
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: event.title,
    accentColor: "#00C853",
    currency: "MXN",
    minPriceCents: minPrice,
    tiers: event.tiers.map((t) => ({
      id: t.id,
      name: t.name,
      kind: t.kind === "table" ? "table" : "general",
      priceCents: toSafeNumber(t.priceCents),
      availability:
        t.capacity - t.soldCount - t.courtesiesCount <= 0
          ? "SoldOut"
          : t.capacity - t.soldCount - t.courtesiesCount <= 10
            ? "LimitedAvailability"
            : "InStock",
      note: t.name,
    })),
    keywords: [event.city, event.category, org.slug],
  };
}

export function simulateFeesFromPayload(rawInput: unknown):
  | { readonly ok: true; readonly breakdown: FeeBreakdownDto }
  | { readonly ok: false; readonly status: 400 | 422; readonly code: string; readonly message: string; readonly details?: Record<string, unknown> } {
  const parsed = feeSimulateRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Payload inválido para simulación de tarifas.",
      details: {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
    };
  }

  try {
    const data = parsed.data;
    const result = calculateOrderBreakdown({
      items: data.items.map((item) => ({
        kind: item.kind,
        unitPriceCents: cents(item.unitPriceCents),
        quantity: item.qty,
      })),
      method: data.method,
      feeBearer: data.feeBearer,
      ...(data.splitBuyerBps !== undefined ? { splitBuyerBps: basisPoints(data.splitBuyerBps) } : {}),
      discountCents: cents(data.discountCents),
    });

    return {
      ok: true,
      breakdown: {
        subtotalCents: toSafeNumber(result.ticketSubtotalCents),
        discountCents: toSafeNumber(result.discountCents),
        netTicketCents: toSafeNumber(result.netTicketCents),
        platformFeeCents: toSafeNumber(result.platformFeeCents),
        platformVatCents: toSafeNumber(result.platformVatCents),
        gatewayFeeCents: toSafeNumber(result.gatewayFeeCents),
        gatewayVatCents: toSafeNumber(result.gatewayVatCents),
        totalFeesCents: toSafeNumber(result.totalFeesCents),
        buyerTotalCents: toSafeNumber(result.buyerTotalCents),
        organizerNetCents: toSafeNumber(result.organizerNetCents),
        applicationFeeCents: toSafeNumber(result.applicationFeeCents),
        speiSavingsCents: toSafeNumber(result.speiSavingsCents),
        formatted: {
          subtotal: formatMxnCents(result.ticketSubtotalCents),
          buyerTotal: formatMxnCents(result.buyerTotalCents),
          organizerNet: formatMxnCents(result.organizerNetCents),
          speiSavings: formatMxnCents(result.speiSavingsCents),
        },
      },
    };
  } catch (err) {
    if (err instanceof MoneyDomainError) {
      return {
        ok: false,
        status: 422,
        code: err.code,
        message: err.message,
      };
    }
    throw err;
  }
}

export interface ApiCoreAppBundle {
  readonly app: Hono<AppEnv>;
  readonly authService: AuthService;
  readonly onboardingStore: OnboardingStore;
  readonly checkoutStore: CheckoutStore;
  readonly crmStore: CrmStore;
  readonly customDomainsStore: CustomDomainsStore;
  readonly rpsStore: RpsStore;
  readonly seatLocksStore: SeatLocksStore;
  readonly studioEventsStore: StudioEventsStore;
  readonly studioFinanceStore: StudioFinanceStore;
  readonly staffStore: StaffStore;
  readonly waitlistResaleStore: WaitlistResaleStore;
  readonly walletsStore: WalletsStore;
  readonly turnstileReplayStore: InMemoryTurnstileReplayStore;
}

export function createApiCoreApp(): ApiCoreAppBundle {
  const apiApp = new Hono<AppEnv>();
  const turnstileReplayStore = new InMemoryTurnstileReplayStore();
  const authService = createAuthService({ turnstileReplayStore });
  const onboardingStore = createOnboardingStore();
  const checkoutStore = createCheckoutStore();
  const crmStore = createCrmStore({ seedDemoData: true });
  const customDomainsStore = createCustomDomainsStore();
  const rpsStore = createRpsStore();
  const seatLocksStore = createSeatLocksStore({ seedDemoData: true });
  const studioEventsStore = createStudioEventsStore({ seedDemoData: true });
  const studioFinanceStore = createStudioFinanceStore({ seedDemoData: true });
  const staffStore = createStaffStore();
  const waitlistResaleStore = createWaitlistResaleStore();
  const walletsStore = createWalletsStore();

  let holdsController: HoldsRuntimeController | null = null;

  // Sembrar organizaciones canónicas del catálogo en onboardingStore, authService y checkoutStore
  const nowSeedIso = "2026-12-01T12:00:00.000Z";
  const seedCatalog = queryCatalog({ includePast: true });
  const allSeedEvents = [...seedCatalog.events, ...seedCatalog.pastEvents];
  const seenOrgIds = new Set<string>();
  for (const ev of allSeedEvents) {
    if (seenOrgIds.has(ev.organizer.id)) continue;
    seenOrgIds.add(ev.organizer.id);
    const trustTier = mapNumericToTrustTier(ev.organizer.trustTier);
    const orgRecord: OnboardingOrganizationRecord = {
      id: ev.organizer.id,
      slug: ev.organizer.slug,
      displayName: ev.organizer.name,
      city: ev.citySlug,
      category: ev.categorySlug,
      legalName: `${ev.organizer.name} S.A. de C.V.`,
      rfc: ev.organizer.trustTier >= 2 ? "EVM240101AB1" : null,
      taxRegimeCode: ev.organizer.trustTier >= 2 ? "601" : null,
      bio: `Organizador verificado en eventos.now (${ev.cityLabel})`,
      supportWhatsapp: null,
      trustTier,
      kycStatus: ev.organizer.trustTier >= 2 ? "verified" : "none",
      kycProviderRef: ev.organizer.trustTier >= 2 ? `kyc_seed_${ev.organizer.slug}` : null,
      openSalesLimitCents: ev.organizer.trustTier === 3 ? 0n : ev.organizer.trustTier === 2 ? 15_000_000n : 0n,
      defaultCurrency: "MXN",
      historyMetrics: {
        completedEventsCount: ev.organizer.trustTier === 3 ? 5 : ev.organizer.trustTier === 2 ? 2 : 0,
        checkinRateBps: 9_000,
        disputeRateBps: 5,
      },
      createdAt: nowSeedIso,
      updatedAt: nowSeedIso,
    };
    onboardingStore.createOrganization(orgRecord);
    authService.store.upsertOrganization({
      id: orgRecord.id,
      slug: orgRecord.slug,
      displayName: orgRecord.displayName,
      trustTier: orgRecord.trustTier,
    });
    checkoutStore.upsertOrganization(orgRecord);

    if (ev.organizer.trustTier >= 2) {
      const stripeAcct = onboardingStore.upsertPaymentAccount({
        id: generateUuidV7(),
        organizationId: orgRecord.id,
        provider: "stripe_connect",
        externalAccountId: `acct_1Seed${ev.organizer.id.slice(-8)}`,
        oauthTokensEnc: null,
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: true,
        country: "MX",
        defaultCurrency: "MXN",
        expiresAt: null,
        connectedAt: nowSeedIso,
        updatedAt: nowSeedIso,
      });
      checkoutStore.upsertPaymentAccount(stripeAcct);
    }
  }

  // Sembrar evento flagship Solaris + boletos demo en staffStore alineados con studioFinanceStore
  const solarisEventId = "019b04a2-8c1e-7a21-b410-9f4a20260101";
  const solarisOrgId = "019b04a2-8c1e-7a21-b410-9f4a20260011";
  const seededSolarisTickets = studioFinanceStore.listTicketsByEvent(solarisOrgId, solarisEventId);
  staffStore.registerEvent({
    eventId: solarisEventId,
    organizationId: solarisOrgId,
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    activeKeyVersion: 1,
    publicKeysByVersion: { 1: DEFAULT_STAFF_PUBLIC_KEY_B64URL },
    tickets: seededSolarisTickets.map((t) => ({
      ticketId: t.ticketId,
      qrNonce: t.qrNonceB64Url,
      ticketTypeKind: "general",
      holderName: "Camila Mendoza",
      status: t.status === "revoked" ? "revoked" : "valid",
    })),
  });

  const syncOrgCrossSlice = (org: OnboardingOrganizationRecord): void => {
    checkoutStore.upsertOrganization(org);
    const existingPublic = rpsStore.getPublicOrgById(org.id);
    rpsStore.upsertPublicOrg({
      id: org.id,
      slug: org.slug,
      name: org.displayName,
      city: existingPublic?.city ?? org.city,
      citySlug: org.city,
      bio: org.bio ?? existingPublic?.bio ?? `${org.displayName} en eventos.now`,
      trustTier: mapTrustTierToNumeric(org.trustTier),
      verifiedBadge: org.kycStatus === "verified",
      socials: existingPublic?.socials ?? [],
      upcomingEvents: existingPublic?.upcomingEvents ?? [],
      pastEventsCount: existingPublic?.pastEventsCount ?? 0,
    });
  };

  const syncStudioEventCrossSlice = (event: StudioEventRecord): void => {
    const org =
      onboardingStore.getOrganizationById(event.organizationId) ??
      authService.store.getOrganizationById(event.organizationId);
    const orgMeta = org
      ? {
          id: org.id,
          slug: org.slug,
          displayName: org.displayName,
          trustTier: org.trustTier,
        }
      : {
          id: event.organizationId,
          slug: `org-${event.organizationId.slice(0, 8)}`,
          displayName: "Organizador",
          trustTier: "tier_1" as TrustTier,
        };

    holdsController?.upsertEvent(studioEventToHoldsDefinition(event, orgMeta));
    if (event.status === "published") {
      upsertCatalogEvent(studioEventToCatalogDto(event, orgMeta));
    } else {
      removeCatalogEvent(event.id);
    }

    if (!studioFinanceStore.getEventForOrg(event.organizationId, event.id)) {
      studioFinanceStore.seedEvent({
        id: event.id,
        organizationId: event.organizationId,
        title: event.title,
        status: event.status === "ended" ? "ended" : "published",
        cancelledAtIso: null,
      });
    }
    if (!staffStore.getEvent(event.id)) {
      staffStore.registerEvent({
        eventId: event.id,
        organizationId: event.organizationId,
        eventTitle: event.title,
        activeKeyVersion: 1,
        publicKeysByVersion: { 1: DEFAULT_STAFF_PUBLIC_KEY_B64URL },
      });
    }
  };

  const handleOrderPaid = async (event: OrderPaidEvent, env?: Env): Promise<void> => {
    // 1. Finalizar hold en InventoryCoordinator (idempotente vía finalizedHolds; impide liberación por DELETE o alarma 10m)
    if (event.holdId && holdsController) {
      await holdsController.markHoldSold(event.holdId, event.orderId, env);
    }

    const order = checkoutStore.getOrderById(event.orderId);
    const hold = event.holdId ? checkoutStore.getHold(event.holdId) : null;
    const eventInfo =
      holdsController?.getEventById(event.eventId) ??
      studioEventsStore.getEventById(event.eventId);
    const eventTitle = hold?.eventTitle ?? eventInfo?.title ?? "Evento eventos.now";
    const buyerName = event.buyerName ?? order?.buyerName ?? "Asistente";

    // Guard idempotente ante reintentos de webhook (ej. fallo transitorio en WORKFLOWS_SVC):
    // si la orden ya fue materializada en studioFinanceStore, saltar Pasos 2-4 para impedir
    // doble comisión RP y boletos/qrNonces huérfanos en staffStore que un reembolso no revocaría.
    const alreadyMaterialized =
      studioFinanceStore.getOrderForOrg(event.organizationId, event.orderId) !== null;

    if (!alreadyMaterialized) {
      const netTicketCents: Cents = order
        ? cents(order.breakdown.netTicketCents)
        : event.organizerNetCents;

      // 2. Atribución RP 30d si la orden trae rpCode
      let attributedRpCode: string | null = event.rpCode ?? order?.rpCode ?? null;
      let rpCommissionCents: Cents = ZERO_CENTS;
      if (attributedRpCode) {
        const attr = resolveRpOrderAttribution(rpsStore, {
          orgId: event.organizationId,
          rpCode: attributedRpCode,
          netTicketCents,
          eventId: event.eventId,
        });
        if (attr.attributed) {
          attributedRpCode = attr.rpCode;
          rpCommissionCents = attr.commissionCents;
          rpsStore.recordAttributedOrder(attr.rpCode, attr.netTicketCents, attr.commissionCents);
        } else {
          attributedRpCode = null;
        }
      }

      const ticketsToIssue: Array<{
        readonly ticketTypeName: string;
        readonly kind: "general" | "seated" | "table" | "cortesia";
      }> = [];
      if (hold && hold.items.length > 0) {
        for (const item of hold.items) {
          const staffKind =
            item.kind === "table"
              ? "table"
              : item.kind === "seated"
                ? "seated"
                : item.kind === "cortesia"
                  ? "cortesia"
                  : "general";
          for (let i = 0; i < item.qty; i += 1) {
            ticketsToIssue.push({ ticketTypeName: item.name, kind: staffKind });
          }
        }
      } else {
        ticketsToIssue.push({ ticketTypeName: "Acceso General", kind: "general" });
      }

      const buyerEmailMasked = maskEmailForStudio(
        event.buyerEmail ?? order?.buyerEmail ?? "guest@eventos.now",
      );
      const methodMap: Record<string, "spei" | "card" | "apple_pay" | "google_pay" | "mp_wallet" | "free"> = {
        spei: "spei",
        card: "card",
        apple_pay: "apple_pay",
        google_pay: "google_pay",
        mercadopago: "mp_wallet",
        free: "free",
      };

      // 3. Registrar orden en Promoter Studio (`studio-events`)
      studioEventsStore.recordOrder({
        id: event.orderId,
        orderCode: event.orderCode,
        organizationId: event.organizationId,
        eventId: event.eventId,
        eventTitle,
        buyerDisplayName: buyerName,
        buyerEmailMasked,
        status: "paid",
        method: methodMap[order?.paymentMethod ?? "card"] ?? "card",
        ticketsCount: ticketsToIssue.length,
        grossCents: event.buyerTotalCents,
        organizerNetCents: event.organizerNetCents,
        rpCode: attributedRpCode,
        rpCommissionCents,
        createdAt: event.paidAt,
      });

      // 4. Emitir boletos + qrNonces canónicos en studioFinanceStore Y staffStore
      if (!studioFinanceStore.getEventForOrg(event.organizationId, event.eventId)) {
        studioFinanceStore.seedEvent({
          id: event.eventId,
          organizationId: event.organizationId,
          title: eventTitle,
          status: "published",
          cancelledAtIso: null,
        });
      }
      if (!staffStore.getEvent(event.eventId)) {
        staffStore.registerEvent({
          eventId: event.eventId,
          organizationId: event.organizationId,
          eventTitle,
          activeKeyVersion: 1,
          publicKeysByVersion: { 1: DEFAULT_STAFF_PUBLIC_KEY_B64URL },
        });
      }

      const stripeAcct = onboardingStore.getPaymentAccount(event.organizationId, "stripe_connect");
      const financeTickets: FinanceTicketRecord[] = [];
      for (const unit of ticketsToIssue) {
        const ticketId = generateUuidV7();
        const qrNonceB64Url = randomQrNonceB64Url();
        financeTickets.push({
          ticketId,
          orderId: event.orderId,
          eventId: event.eventId,
          organizationId: event.organizationId,
          qrNonceB64Url,
          status: "valid",
        });
        staffStore.upsertTicket(
          event.eventId,
          {
            ticketId,
            qrNonce: qrNonceB64Url,
            ticketTypeKind: unit.kind,
            holderName: buyerName,
            status: "valid",
          },
          Date.parse(event.paidAt) || Date.now(),
        );
      }

      studioFinanceStore.seedOrder(
        {
          id: event.orderId,
          orderCode: event.orderCode,
          organizationId: event.organizationId,
          eventId: event.eventId,
          eventTitle,
          buyerDisplayName: buyerName,
          buyerEmailMasked,
          provider: event.gateway,
          externalPaymentId: event.externalTxId,
          stripeAccountId: event.gateway === "stripe_connect" ? (stripeAcct?.externalAccountId ?? null) : null,
          paymentMethod: order?.paymentMethod ?? "card",
          status: "paid",
          paidAmountCents: event.buyerTotalCents,
          organizerNetCents: event.organizerNetCents,
          platformFeeCents: event.applicationFeeCents,
          rpCode: attributedRpCode,
          createdAtIso: event.paidAt,
          refundedAmountCents: ZERO_CENTS,
          refundedAtIso: null,
        },
        financeTickets,
      );
    }

    // 5. Despachar OrderFulfillmentWorkflow vía Service Binding WORKFLOWS_SVC cuando esté enlazado
    if (env) {
      const workflowsSvc: unknown = Reflect.get(env, "WORKFLOWS_SVC");
      const triggerFn: unknown =
        workflowsSvc && typeof workflowsSvc === "object"
          ? Reflect.get(workflowsSvc, "triggerOrderFulfillment")
          : undefined;
      if (typeof triggerFn === "function") {
        const fulfillmentItems =
          hold && hold.items.length > 0
            ? hold.items.map((item) => ({
                releaseId: item.releaseId,
                tierName: item.name,
                kind: item.kind,
                qty: item.qty,
                unitPriceCents: toSafeNumber(item.unitPriceCents),
              }))
            : [
                {
                  releaseId: generateUuidV7(),
                  tierName: "Acceso General",
                  kind: "general" as const,
                  qty: 1,
                  unitPriceCents: toSafeNumber(event.buyerTotalCents),
                },
              ];
        await (
          triggerFn as (payload: Record<string, unknown>) => Promise<{ readonly workflowId: string }>
        ).call(workflowsSvc, {
          orderId: event.orderId,
          eventId: event.eventId,
          eventTitle,
          orderCode: event.orderCode,
          provider: event.gateway,
          externalTxId: event.externalTxId,
          buyerEmail: event.buyerEmail ?? order?.buyerEmail ?? "guest@eventos.now",
          buyerName,
          currency: "MXN",
          totalCents: toSafeNumber(event.buyerTotalCents),
          items: fulfillmentItems,
        });
      }
    }
  };

  const handleWebhookDisputeOrRefund = async (
    input: {
      readonly orderId: string;
      readonly eventId: string;
      readonly organizationId: string;
      readonly status: "disputed" | "refunded";
      readonly reason: "chargeback_dispute" | "refund";
      readonly occurredAtIso: string;
    },
  ): Promise<void> => {
    const revoked = studioFinanceStore.revokeOrderNonces({
      orgId: input.organizationId,
      orderId: input.orderId,
      reason: input.reason,
      actorUserId: "00000000-0000-7000-8000-000000000000",
      revokedAtIso: input.occurredAtIso,
    });
    const revokedMs = Date.parse(input.occurredAtIso) || Date.now();
    for (const rec of revoked) {
      staffStore.revokeTicketNonce(rec.eventId, rec.qrNonceB64Url, rec.reason, revokedMs);
      walletsStore.revokeTicket(rec.ticketId, rec.reason, revokedMs);
    }
    const financeOrder = studioFinanceStore.getOrderForOrg(input.organizationId, input.orderId);
    if (financeOrder) {
      studioFinanceStore.markOrderStatus({
        orgId: input.organizationId,
        orderId: input.orderId,
        status: input.status,
        refundedAmountCents: financeOrder.paidAmountCents,
        refundedAtIso: input.occurredAtIso,
      });
    }
    studioEventsStore.updateOrderStatus(
      input.organizationId,
      input.orderId,
      input.status === "disputed" ? "cancelled" : "refunded",
    );
  };

  const handleOrderDisputed = async (event: OrderDisputedEvent): Promise<void> => {
    await handleWebhookDisputeOrRefund({
      orderId: event.orderId,
      eventId: event.eventId,
      organizationId: event.organizationId,
      status: "disputed",
      reason: "chargeback_dispute",
      occurredAtIso: event.disputedAt,
    });
  };

  const handleOrderRefunded = async (event: OrderRefundedEvent): Promise<void> => {
    await handleWebhookDisputeOrRefund({
      orderId: event.orderId,
      eventId: event.eventId,
      organizationId: event.organizationId,
      status: "refunded",
      reason: "refund",
      occurredAtIso: event.refundedAt,
    });
  };

  apiApp.use("*", async (c, next) => {
    const incomingId = c.req.header("X-Request-Id")?.trim();
    const requestId = incomingId && isValidUuid(incomingId) ? incomingId : generateUuidV7();
    c.set("requestId", requestId);

    const origin = c.req.header("Origin");
    const envName = resolveEnvironmentName(c.env);
    const allowedOrigin = resolveCorsOrigin(origin, envName);

    if (c.req.method === "OPTIONS") {
      const res = new Response(null, { status: 204 });
      res.headers.set("X-Request-Id", requestId);
      if (allowedOrigin) {
        res.headers.set("Access-Control-Allow-Origin", allowedOrigin);
        res.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.headers.set(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type, Idempotency-Key, X-Turnstile-Token, X-Queue-Pass, X-Request-Id, X-Staff-Device-Id, X-Hold-Token, X-Lock-Token, X-Session-Id, X-Order-Token, X-Internal-Purge-Secret",
        );
        res.headers.set("Access-Control-Allow-Credentials", "true");
        res.headers.set("Vary", "Origin");
      }
      return res;
    }

    await next();

    c.header("X-Request-Id", requestId);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    if (allowedOrigin) {
      c.header("Access-Control-Allow-Origin", allowedOrigin);
      c.header("Access-Control-Allow-Credentials", "true");
      c.header("Vary", "Origin");
    }
  });

  apiApp.get("/health", (c) =>
    c.json({
      ok: true,
      service: "eventos-api-core",
      environment: resolveEnvironmentName(c.env),
      request_id: c.get("requestId"),
    }),
  );

  apiApp.get("/api/v1/me/summary", createMeSummaryHandler(authService));
  apiApp.get("/.well-known/webauthn", createWellKnownWebAuthnHandler(authService));
  apiApp.route("/api/v1/auth", createAuthRoutes(authService));
  apiApp.route(
    "/api/v1",
    createRpsRoutes({
      authService,
      store: rpsStore,
      resolveEventOwner: ({ eventId, eventSlug }) => {
        const fromStudioById = eventId ? studioEventsStore.getEventById(eventId) : null;
        const fromStudioBySlug = eventSlug ? studioEventsStore.getEventBySlug(eventSlug) : null;
        if (fromStudioById && fromStudioBySlug && fromStudioById.id !== fromStudioBySlug.id) {
          return null;
        }
        const fromStudio = fromStudioById ?? fromStudioBySlug;
        if (fromStudio) {
          return {
            id: fromStudio.id,
            slug: fromStudio.slug,
            organizationId: fromStudio.organizationId,
          };
        }
        const fromHolds = eventId ? holdsController?.getEventById(eventId) : null;
        if (fromHolds && (!eventSlug || fromHolds.slug === eventSlug)) {
          return {
            id: fromHolds.id,
            slug: fromHolds.slug,
            organizationId: fromHolds.organizer.id,
          };
        }
        return null;
      },
    }),
  );
  apiApp.route(
    "/api/v1/orgs",
    createOrgsOnboardingRoutes({
      authService,
      store: onboardingStore,
      onOrganizationChanged: syncOrgCrossSlice,
      onPaymentAccountChanged: (acct) => {
        checkoutStore.upsertPaymentAccount(acct);
      },
    }),
  );
  apiApp.route(
    "/api/v1",
    createHoldsRoutes({
      checkoutStore,
      turnstileReplayStore,
      onControllerReady: (ctrl) => {
        holdsController = ctrl;
      },
    }),
  );
  apiApp.route(
    "/api/v1",
    createCheckoutRoutes({
      store: checkoutStore,
      onboardingStore,
      turnstileReplayStore,
      onOrderPaid: handleOrderPaid,
    }),
  );
  apiApp.route(
    "/api/v1/studio",
    createStudioEventsRoutes({
      authService,
      onboardingStore,
      store: studioEventsStore,
      onEventSynced: syncStudioEventCrossSlice,
    }),
  );
  apiApp.route(
    "/api/v1/studio",
    createStudioFinanceRoutes({
      authService,
      store: studioFinanceStore,
      onNoncesRevoked: (records) => {
        for (const rec of records) {
          const revokedMs = Date.parse(rec.revokedAtIso) || Date.now();
          staffStore.revokeTicketNonce(rec.eventId, rec.qrNonceB64Url, rec.reason, revokedMs);
          walletsStore.revokeTicket(rec.ticketId, rec.reason, revokedMs);
        }
      },
      onOrderStatusChanged: ({ orgId, orderId, status, refundedAtIso }) => {
        checkoutStore.transitionOrderStatus(orderId, status, { updatedAt: refundedAtIso });
        studioEventsStore.updateOrderStatus(
          orgId,
          orderId,
          status === "disputed" ? "cancelled" : "refunded",
        );
      },
      onEventCancelled: ({ orgId, eventId, cancelledAtIso }) => {
        holdsController?.setEventStatus(eventId, "cancelled");
        removeCatalogEvent(eventId);
        const existingEv = studioEventsStore.getEventByIdForOrg(orgId, eventId);
        if (existingEv) {
          studioEventsStore.saveEvent({
            ...existingEv,
            status: "ended",
            updatedAt: cancelledAtIso,
          });
        }
      },
    }),
  );
  apiApp.route(
    "/api/v1/studio",
    createCrmRoutes({
      authService,
      store: crmStore,
    }),
  );
  apiApp.route(
    "/api/v1/studio",
    createAiCopilotRoutes({
      authService,
    }),
  );
  apiApp.route(
    "/api/v1",
    createDomainsRoutes({
      authService,
      store: customDomainsStore,
      resolveOrganization: (orgId) =>
        onboardingStore.getOrganizationById(orgId) ?? authService.store.getOrganizationById(orgId),
    }),
  );
  apiApp.route(
    "/api/v1",
    createWaitlistResaleRoutes({
      authService,
      store: waitlistResaleStore,
      turnstile: { replayStore: turnstileReplayStore },
      onTicketNonceRevoked: (ev) => {
        staffStore.revokeTicketNonce(ev.eventId, ev.oldQrNonceB64Url, ev.reason, ev.revokedAtMs);
        staffStore.upsertTicket(
          ev.eventId,
          {
            ticketId: ev.newTicketId,
            qrNonce: ev.newQrNonceB64Url,
            ticketTypeKind: ev.ticketTypeKind,
            holderName: ev.newHolderName,
            seatLabel: ev.seatLabel,
            status: "valid",
          },
          ev.revokedAtMs,
        );
        walletsStore.revokeTicket(ev.oldTicketId, ev.walletRevokeReason, ev.revokedAtMs);
      },
    }),
  );
  apiApp.route(
    "/api/v1",
    createSeatLocksRoutes({
      authService,
      store: seatLocksStore,
      resolveEventOrgId: (eventId) =>
        studioEventsStore.getEventById(eventId)?.organizationId ??
        holdsController?.getEventById(eventId)?.organizer.id ??
        null,
    }),
  );
  apiApp.route("/api/v1", createWalletsRoutes({ authService, store: walletsStore }));
  apiApp.route("/api/v1/staff", createStaffRoutes({ store: staffStore }));
  apiApp.route(
    "/api/webhooks",
    createWebhookRoutes({
      store: checkoutStore,
      onOrderPaid: handleOrderPaid,
      onOrderDisputed: handleOrderDisputed,
      onOrderRefunded: handleOrderRefunded,
    }),
  );

  apiApp.route(
    "/api/v1/catalog",
    createCatalogRoutes({
      authService,
      resolveOrgSlug: (orgId) => {
        const org = onboardingStore.getOrganizationById(orgId);
        if (!org || org.trustTier === "suspended") return null;
        return org.slug;
      },
    }),
  );
  apiApp.route("/api/v1/search", createSearchRoutes());
  apiApp.route("/api/v1/og", createOgRoutes({ rpsStore }));

  apiApp.post("/api/v1/fees/simulate", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const res = simulateFeesFromPayload(body);
    if (!res.ok) {
      return errorResponse(c, res.status, res.code, res.message, false, res.details);
    }
    return c.json(res.breakdown, 200);
  });

  apiApp.notFound((c) => errorResponse(c, 404, "NOT_FOUND", "Endpoint no encontrado en api-core.", false));

  apiApp.onError((_err, c) =>
    errorResponse(c, 500, "INTERNAL_ERROR", "Error interno al procesar la solicitud.", true),
  );

  return {
    app: apiApp,
    authService,
    onboardingStore,
    checkoutStore,
    crmStore,
    customDomainsStore,
    rpsStore,
    seatLocksStore,
    studioEventsStore,
    studioFinanceStore,
    staffStore,
    waitlistResaleStore,
    walletsStore,
    turnstileReplayStore,
  };
}

let cachedDefaultBundle: ApiCoreAppBundle | null = null;

/**
 * Inicialización diferida dentro del request handler (regla estricta de Cloudflare Workers:
 * prohibido invocar `crypto.getRandomValues` / `generateUuidV7` en global module scope).
 */
function getDefaultBundle(): ApiCoreAppBundle {
  if (!cachedDefaultBundle) {
    cachedDefaultBundle = createApiCoreApp();
  }
  return cachedDefaultBundle;
}

export const app = {
  fetch(
    request: Request,
    env?: Env,
    executionCtx?: ExecutionContext,
  ): Response | Promise<Response> {
    return getDefaultBundle().app.fetch(request, env, executionCtx);
  },
};

export default class ApiCoreEntrypoint extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Response | Promise<Response> {
    return getDefaultBundle().app.fetch(request, this.env, this.ctx);
  }

  async simulateFees(rawInput: unknown): Promise<FeeBreakdownDto> {
    const res = simulateFeesFromPayload(rawInput);
    if (!res.ok) {
      throw new Error(`${res.code}: ${res.message}`);
    }
    return res.breakdown;
  }

  async getCatalog(params: {
    city?: string;
    category?: string;
    window?: string;
    includePast?: boolean;
  } = {}): Promise<CatalogResponseDto> {
    return queryCatalog(params);
  }

  async getTaxonomyManifest(): Promise<TaxonomyManifestDto> {
    return buildTaxonomyManifest();
  }

  async purgeCacheTags(tags: readonly string[]): Promise<{
    readonly purgedTags: readonly string[];
    readonly purgedUrls: number;
    readonly durationMs: number;
  }> {
    return purgeCatalogCacheTags(tags);
  }

  async searchEvents(params: SearchQueryInput = {}): Promise<SearchResponseDto> {
    return searchCatalogEvents(params, { env: this.env });
  }
}
