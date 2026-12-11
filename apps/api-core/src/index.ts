/**
 * Golden Path GP-2 — `apps/api-core` (Hono + `@eventos/ticketing-domain` + Service Binding RPC).
 * Cumple ADR-001, ADR-005, ADR-010 y api-contracts.md.
 * Integración cross-slice completa: Auth <-> Orgs/Onboarding <-> Holds <-> Checkout <-> Webhooks
 * <-> RPS <-> Studio Events <-> Studio Finance <-> Staff Door <-> Catalog/Search/OG.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AnyEventosPgDb } from "@eventos/db";
import { WorkerEntrypoint } from "cloudflare:workers";
import { createProductionOAuthAdapter } from "./adapters/oauth-providers";
import {
  createProductionKycVerifierAdapter,
  createProductionPaymentOnboardingAdapter,
} from "./adapters/onboarding-providers";
import { publishToQueueIfBound } from "./adapters/queues-dispatcher";
import type { StripeFetchLike } from "./adapters/stripe";
import {
  createAuthPgBridge,
  deletePaymentAccountFromPg,
  isLocalDevOrTestEnv,
  persistBoxOfficeOrderToPg,
  persistBoxOfficeVoidToPg,
  persistCheckoutOrderToPg,
  persistFreeOrderSettlementToPg,
  persistIssuedTicketForPaidOrderToPg,
  persistOrganizationCreatedToPg,
  persistOrganizationProfileToPg,
  persistPaymentAccountToPg,
  persistRpLinkToPg,
  persistStudioEventToPg,
  persistWebhookClaimAndSettleToPg,
  persistWebhookRevocationToPg,
  readPaidOrderItemsFromPg,
  readPublicCatalogFromPg,
  readUserTicketsFromPg,
  resolvePersistenceMode,
  resolvePublicOrgBySlugFromPg,
  resolvePublicRpCodeFromPg,
  type InjectedPgHandles,
} from "./persistence/pg-runtime";
import {
  MoneyDomainError,
  ZERO_CENTS,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  decodeBase64UrlStrict,
  encodeBase64Url,
  feeSimulateRequestSchema,
  formatMxnCents,
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  isValidUuid,
  signTicketQr,
  toSafeNumber,
  type Cents,
  type EventSigningKeyPair,
  type LineItemKind,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  createAuthRoutes,
  createAuthService,
  createMeSummaryHandler,
  createWellKnownWebAuthnHandler,
} from "./auth";
import type { OtpDeliveryAdapter } from "./auth/otp";
import type { AuthService } from "./auth/service";
import type { TurnstileVerifier } from "./auth/turnstile";
import { readOptionalEnvValue, type TrustTier } from "./auth/types";
import { requireAuth } from "./middleware/rbac";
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
import {
  createStudioBoxOfficeRoutes,
  createStudioBoxOfficeStore,
  type StudioBoxOfficeStore,
} from "./routes/v1/studio-box-office";
import {
  createCrmRoutes,
  createCrmStore,
  createPublicCrmUnsubscribeHandler,
  type CrmStore,
} from "./routes/v1/crm";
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
  type KycVerifierAdapter,
  type OnboardingOrganizationRecord,
  type OnboardingStore,
  type OrgChangedHookContext,
  type PaymentAccountChangedHookContext,
  type PaymentOnboardingProviderAdapter,
} from "./routes/v1/orgs-onboarding";
import {
  RP_ATTRIBUTION_MAX_AGE_SECONDS,
  RP_COOKIE_NAME,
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
  type StudioEventSyncedContext,
  type StudioEventsStore,
} from "./routes/v1/studio-events";
import {
  createStudioFinanceRoutes,
  createStudioFinanceStore,
  type ExportContainerDispatcher,
  type FinanceTicketRecord,
  type StudioExportJobDto,
  type StudioFinanceStore,
} from "./routes/v1/studio-finance";
import {
  createWaitlistResaleRoutes,
  createWaitlistResaleStore,
  type EventSigningKeyMaterial,
  type WaitlistResaleController,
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
const ALLOWED_STAGING_ORIGINS = new Set([
  "https://staging.eventos.now",
  "https://studio-staging.eventos.now",
]);

// RFC 8410 DER SubjectPublicKeyInfo prefix for raw 32-byte Ed25519 public key
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

interface ResolvedSigningKeyMaterial extends EventSigningKeyMaterial {
  readonly privateKeyPkcs8Bytes: Uint8Array;
}

async function deriveEd25519KeyMaterialFromPkcs8(
  pkcs8B64Url: string,
  explicitPublicKeySpkiB64Url?: string,
): Promise<ResolvedSigningKeyMaterial | null> {
  const pkcs8Bytes = decodeBase64UrlStrict(pkcs8B64Url);
  if (!pkcs8Bytes || pkcs8Bytes.byteLength < 32) return null;
  try {
    const privateKey = await importEd25519PrivateKey(pkcs8Bytes);
    if (explicitPublicKeySpkiB64Url) {
      const publicKey = await importEd25519PublicKey(explicitPublicKeySpkiB64Url);
      return {
        keyVersion: 1,
        privateKey,
        publicKey,
        publicKeySpkiB64Url: explicitPublicKeySpkiB64Url,
        privateKeyPkcs8Bytes: pkcs8Bytes,
      };
    }
    const extractablePrivate = await globalThis.crypto.subtle.importKey(
      "pkcs8",
      new Uint8Array(pkcs8Bytes),
      { name: "Ed25519" },
      true,
      ["sign"],
    );
    const jwk = await globalThis.crypto.subtle.exportKey("jwk", extractablePrivate);
    if (typeof jwk.x !== "string" || jwk.x.length === 0) return null;
    const rawPubBytes = decodeBase64UrlStrict(jwk.x);
    if (!rawPubBytes || rawPubBytes.byteLength !== 32) return null;
    const spkiBytes = new Uint8Array(ED25519_SPKI_PREFIX.byteLength + 32);
    spkiBytes.set(ED25519_SPKI_PREFIX, 0);
    spkiBytes.set(rawPubBytes, ED25519_SPKI_PREFIX.byteLength);
    const publicKeySpkiB64Url = encodeBase64Url(spkiBytes);
    const publicKey = await importEd25519PublicKey(publicKeySpkiB64Url);
    return {
      keyVersion: 1,
      privateKey,
      publicKey,
      publicKeySpkiB64Url,
      privateKeyPkcs8Bytes: pkcs8Bytes,
    };
  } catch {
    return null;
  }
}

interface AllocatedOrderTicketRecord {
  readonly ticketId: string;
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly eventTitle: string;
  readonly releaseId: string;
  readonly tierName: string;
  readonly kind: LineItemKind;
  readonly seatLabel: string | null;
  readonly subtotalCents: number;
  readonly ownerUserId: string | null;
  readonly ownerEmailNormalized: string | null;
  readonly holderName: string;
  readonly keyVersion: number;
  readonly qrNonceB64Url: string;
  readonly qrPayload: string;
  status: "valid" | "checked_in" | "transferred" | "revoked" | "refunded";
  readonly issuedAtIso: string;
  updatedAtIso: string;
}

function resolveEnvironmentName(env: Env | undefined): string {
  if (!env) return "production";
  const raw: unknown = Reflect.get(env, "ENVIRONMENT");
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : "production";
}

function resolveCorsOrigin(origin: string | undefined, envName: string): string | null {
  if (!origin) return null;
  if (ALLOWED_PROD_ORIGINS.has(origin)) return origin;
  if (envName === "staging" && ALLOWED_STAGING_ORIGINS.has(origin)) return origin;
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
  readonly studioBoxOfficeStore: StudioBoxOfficeStore;
  readonly staffStore: StaffStore;
  readonly waitlistResaleStore: WaitlistResaleStore;
  readonly walletsStore: WalletsStore;
  readonly turnstileReplayStore: InMemoryTurnstileReplayStore;
}

export interface CreateApiCoreAppOptions {
  readonly seedDemoData?: boolean | undefined;
  readonly enforceDbBindingInProd?: boolean | undefined;
  readonly pgWriteDb?: AnyEventosPgDb | undefined;
  readonly pgReadDb?: AnyEventosPgDb | undefined;
  readonly boundEnv?: Env | undefined;
  readonly otpDelivery?: OtpDeliveryAdapter | undefined;
  readonly turnstileVerifier?: TurnstileVerifier | undefined;
  readonly paymentAdapter?: PaymentOnboardingProviderAdapter | undefined;
  readonly kycAdapter?: KycVerifierAdapter | undefined;
  readonly stripeFetchImpl?: StripeFetchLike | undefined;
}

export function createApiCoreApp(options: CreateApiCoreAppOptions = {}): ApiCoreAppBundle {
  const seedDemoData = options.seedDemoData ?? true;
  const enforceDbBindingInProd = options.enforceDbBindingInProd ?? false;
  const injectedPg: InjectedPgHandles | undefined =
    options.pgWriteDb || options.pgReadDb
      ? { writeDb: options.pgWriteDb, readDb: options.pgReadDb }
      : undefined;
  const requestEnvStorage = new AsyncLocalStorage<Env>();
  const resolveBoundEnv = (): Env | undefined => requestEnvStorage.getStore() ?? options.boundEnv;
  const orderItemIdsByOrder = new Map<string, ReadonlyMap<string, string>>();

  const apiApp = new Hono<AppEnv>();
  const turnstileReplayStore = new InMemoryTurnstileReplayStore();
  const authService = createAuthService({
    pgBridge: createAuthPgBridge(injectedPg),
    turnstileReplayStore,
    oauthAdapter: createProductionOAuthAdapter(resolveBoundEnv),
    ...(options.otpDelivery ? { otpDelivery: options.otpDelivery } : {}),
    ...(options.turnstileVerifier ? { turnstileVerifier: options.turnstileVerifier } : {}),
  });
  const onboardingStore = createOnboardingStore();
  const checkoutStore = createCheckoutStore();
  const crmStore = createCrmStore({ seedDemoData });
  const customDomainsStore = createCustomDomainsStore();
  const rpsStore = createRpsStore({ seedDemoData });
  const seatLocksStore = createSeatLocksStore({ seedDemoData });
  const studioEventsStore = createStudioEventsStore({ seedDemoData });
  const studioFinanceStore = createStudioFinanceStore({ seedDemoData });
  const studioBoxOfficeStore = createStudioBoxOfficeStore();
  const staffStore = createStaffStore();
  const waitlistResaleStore = createWaitlistResaleStore();
  const walletsStore = createWalletsStore();

  let holdsController: HoldsRuntimeController | null = null;
  let waitlistResaleController: WaitlistResaleController | null = null;

  // AUD1-05 / AUD2-03: Resolución de llave Ed25519 REAL (cero llave dummy 0x11).
  // En prod/staging/unset exige ED25519_SIGNING_PRIVATE_KEY_B64URL (fail-closed); en dev/test genera par efímero real.
  let cachedEnvKeySource: string | null = null;
  let cachedEnvKeyMaterial: ResolvedSigningKeyMaterial | null = null;
  let devEphemeralKeyPair: EventSigningKeyPair | null = null;

  const resolveEventSigningKeyMaterial = async (
    env: Env | undefined,
  ): Promise<ResolvedSigningKeyMaterial | null> => {
    const privB64 = readOptionalEnvValue(env, "ED25519_SIGNING_PRIVATE_KEY_B64URL");
    const pubB64 = readOptionalEnvValue(env, "ED25519_SIGNING_PUBLIC_KEY_B64URL");
    if (privB64) {
      const cacheKey = `${privB64}::${pubB64 ?? ""}`;
      if (cachedEnvKeySource === cacheKey && cachedEnvKeyMaterial) {
        return cachedEnvKeyMaterial;
      }
      const derived = await deriveEd25519KeyMaterialFromPkcs8(privB64, pubB64);
      if (!derived) return null;
      cachedEnvKeySource = cacheKey;
      cachedEnvKeyMaterial = derived;
      return derived;
    }

    const envName = resolveEnvironmentName(env);
    if (envName !== "development" && envName !== "test") {
      return null;
    }

    if (!devEphemeralKeyPair) {
      devEphemeralKeyPair = await generateEventSigningKeyPair();
    }
    return {
      keyVersion: 1,
      privateKey: devEphemeralKeyPair.privateKey,
      publicKey: devEphemeralKeyPair.publicKey,
      publicKeySpkiB64Url: devEphemeralKeyPair.publicKeySpkiB64Url,
      privateKeyPkcs8Bytes: devEphemeralKeyPair.privateKeyPkcs8Bytes,
    };
  };

  // Registro canónico de boletos emitidos por orden y por ticketId (compartido por handleOrderPaid, transfers/resales y GET /api/v1/me/tickets)
  const allocatedTicketsByOrder = new Map<string, readonly AllocatedOrderTicketRecord[]>();
  const issuedTicketsById = new Map<string, AllocatedOrderTicketRecord>();

  const updateIssuedTicketStatus = (
    ticketId: string,
    status: AllocatedOrderTicketRecord["status"],
    atMs: number,
  ): void => {
    const rec = issuedTicketsById.get(ticketId);
    if (!rec) return;
    rec.status = status;
    rec.updatedAtIso = new Date(atMs).toISOString();
  };

  // Seguimiento de eventos conocidos en staffStore para inyectar su llave Ed25519 real al atender requests
  const knownStaffEventIds = new Set<string>();
  const ensureStaffEventPublicKey = async (
    eventId: string,
    env: Env | undefined,
  ): Promise<EventSigningKeyMaterial | null> => {
    const keyMaterial = await resolveEventSigningKeyMaterial(env);
    if (!keyMaterial) return null;
    if (staffStore.getEvent(eventId)) {
      staffStore.setEventPublicKey(eventId, keyMaterial.keyVersion, keyMaterial.publicKeySpkiB64Url);
    }
    return keyMaterial;
  };

  // Sembrar organizaciones canónicas del catálogo SOLO en development/test (NUNCA en staging/production)
  const nowSeedIso = "2026-12-01T12:00:00.000Z";
  if (seedDemoData) {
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

  // Sembrar evento flagship Solaris + boletos demo en staffStore (sin llave dummy 0x11; llave Ed25519 real se deriva por entorno)
  const solarisEventId = "019b04a2-8c1e-7a21-b410-9f4a20260101";
  const solarisOrgId = "019b04a2-8c1e-7a21-b410-9f4a20260011";
  const seededSolarisTickets = studioFinanceStore.listTicketsByEvent(solarisOrgId, solarisEventId);
  staffStore.registerEvent({
    eventId: solarisEventId,
    organizationId: solarisOrgId,
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    activeKeyVersion: 1,
    publicKeysByVersion: {},
    tickets: seededSolarisTickets.map((t) => ({
      ticketId: t.ticketId,
      qrNonce: t.qrNonceB64Url,
      ticketTypeKind: "general",
      holderName: "Camila Mendoza",
      status: t.status === "revoked" ? "revoked" : "valid",
    })),
  });
  knownStaffEventIds.add(solarisEventId);
  waitlistResaleStore.registerEvent({
    eventId: solarisEventId,
    organizationId: solarisOrgId,
    slug: "solaris-sessions-vinicola-el-marques",
    title: "Solaris Sessions · Vinícola El Marqués",
    resaleMaxCapBps: 10_000,
    allowResale: true,
    allowTransfer: true,
    keyVersion: 1,
  });
  } // end if (seedDemoData)

  const syncOrgCrossSlice = async (
    org: OnboardingOrganizationRecord,
    ctx?: OrgChangedHookContext,
  ): Promise<void> => {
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
    if (ctx?.actorUserId) {
      if (ctx.isNew && ctx.memberId) {
        await persistOrganizationCreatedToPg(ctx.env ?? resolveBoundEnv(), injectedPg, {
          userId: ctx.actorUserId,
          organizationId: org.id,
          memberId: ctx.memberId,
          slug: org.slug,
          displayName: org.displayName,
          bio: org.bio,
          supportWhatsapp: org.supportWhatsapp,
        });
      } else {
        await persistOrganizationProfileToPg(ctx.env ?? resolveBoundEnv(), injectedPg, {
          userId: ctx.actorUserId,
          orgId: org.id,
          displayName: org.displayName,
          bio: org.bio,
          supportWhatsapp: org.supportWhatsapp,
          legalName: org.legalName,
          rfc: org.rfc,
          taxRegimeCode: org.taxRegimeCode,
        });
      }
    }
  };

  const syncStudioEventCrossSlice = async (
    event: StudioEventRecord,
    ctx?: StudioEventSyncedContext,
  ): Promise<void> => {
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
        publicKeysByVersion: {},
      });
      knownStaffEventIds.add(event.id);
    }
    if (!waitlistResaleStore.getEvent(event.id)) {
      waitlistResaleStore.registerEvent({
        eventId: event.id,
        organizationId: event.organizationId,
        slug: event.slug,
        title: event.title,
        resaleMaxCapBps: 10_000,
        allowResale: true,
        allowTransfer: true,
        keyVersion: 1,
      });
    }

    const effectiveEnv = ctx?.env ?? resolveBoundEnv();
    const mode = resolvePersistenceMode(effectiveEnv, injectedPg);
    if (ctx?.actorUserId && (mode === "hyperdrive_pg17" || mode === "injected_pg17")) {
      const keyMaterial = await resolveEventSigningKeyMaterial(effectiveEnv);
      if (!keyMaterial) {
        throw new Error("SIGNING_KEY_UNAVAILABLE");
      }
      await persistStudioEventToPg(effectiveEnv, injectedPg, {
        userId: ctx.actorUserId,
        isNew: ctx.isNew === true,
        eventId: event.id,
        organizationId: event.organizationId,
        slug: event.slug,
        title: event.title,
        subtitle: event.description.slice(0, 120) || null,
        category: event.category,
        city: event.city,
        venueName: event.venueName,
        startsAtIso: event.startsAt,
        status: event.status,
        qrPublicKeyB64: keyMaterial.publicKeySpkiB64Url,
        qrPrivateKeyPkcs8Bytes: keyMaterial.privateKeyPkcs8Bytes,
        tiers: event.tiers.map((tier) => ({
          id: tier.id,
          kind:
            tier.kind === "table"
              ? "table"
              : tier.kind === "seated"
                ? "seated"
                : tier.kind === "cortesia"
                  ? "cortesia"
                  : tier.kind === "addon"
                    ? "addon"
                    : "general",
          name: tier.name,
          priceCents: tier.priceCents,
          capacity: tier.capacity,
          status:
            tier.status === "paused"
              ? "paused"
              : tier.status === "scheduled"
                ? "scheduled"
                : "active",
        })),
      });
    }

    if (event.status === "published") {
      await publishToQueueIfBound(effectiveEnv, "SEARCH_INDEX_QUEUE", {
        action: "upsert",
        eventId: event.id,
        slug: event.slug,
      }).catch(() => undefined);
    }
  };

  const handleOrderPaid = async (event: OrderPaidEvent, env?: Env): Promise<void> => {
    const envName = resolveEnvironmentName(env);
    const isLocalDev = envName === "development" || envName === "test";

    // 1. AUD2-04: Finalizar hold en InventoryCoordinator y VERIFICAR `finalized.finalized` (fail-closed anti-oversell)
    if (event.holdId && holdsController) {
      const finalized = await holdsController.markHoldSold(event.holdId, event.orderId, env);
      if (!finalized.finalized) {
        console.warn(
          JSON.stringify({
            service: "eventos-api-core",
            domain: "checkout",
            event: "oversell_prevented",
            outcome: "deny",
            orderId: event.orderId,
            holdId: event.holdId,
            eventId: event.eventId,
            organizationId: event.organizationId,
            timestamp: event.paidAt,
          }),
        );
        if (event.gateway !== "free" && env) {
          const workflowsSvc: unknown = Reflect.get(env, "WORKFLOWS_SVC");
          const refundFn: unknown =
            workflowsSvc && typeof workflowsSvc === "object"
              ? Reflect.get(workflowsSvc, "triggerRefundAndRevoke")
              : undefined;
          if (typeof refundFn === "function") {
            const stripeAcct = onboardingStore.getPaymentAccount(
              event.organizationId,
              "stripe_connect",
            );
            await (
              refundFn as (payload: Record<string, unknown>) => Promise<{ readonly workflowId: string }>
            ).call(workflowsSvc, {
              orderId: event.orderId,
              eventId: event.eventId,
              organizationId: event.organizationId,
              actorUserId: "00000000-0000-7000-8000-000000000000",
              reason: "oversell_prevented",
              provider: event.gateway,
              externalPaymentId: event.externalTxId,
              ...(event.gateway === "stripe_connect" && stripeAcct?.externalAccountId
                ? { stripeAccountId: stripeAcct.externalAccountId }
                : {}),
              refundApplicationFee: true,
              amountCents: toSafeNumber(event.buyerTotalCents),
              originalAmountCents: toSafeNumber(event.buyerTotalCents),
              idempotencyKey: `refund-${event.orderId}`,
              tickets: [],
            });
          } else if (!isLocalDev) {
            throw new Error("OVERSELL_REFUND_WORKFLOW_UNAVAILABLE");
          }
        }
        checkoutStore.transitionOrderStatus(event.orderId, "refunded", {
          updatedAt: event.paidAt,
        });
        // Jamás emitir boletos si el hold no pudo finalizarse
        return;
      }
    }

    const order = checkoutStore.getOrderById(event.orderId);
    const hold = event.holdId ? checkoutStore.getHold(event.holdId) : null;
    const eventInfo =
      holdsController?.getEventById(event.eventId) ??
      studioEventsStore.getEventById(event.eventId);
    const eventTitle = hold?.eventTitle ?? eventInfo?.title ?? "Evento eventos.now";

    if (event.gateway === "free") {
      try {
        const freePg = await persistFreeOrderSettlementToPg(
          env,
          injectedPg,
          event.orderId,
          event.paidAt,
        );
        // HIGH-1 / HIGH-5: If PG17 rejected or already settled this free order, never mint tickets
        if (freePg.persisted && !freePg.settled) {
          return;
        }
      } catch (err) {
        if (!isLocalDev) {
          throw err;
        }
      }
    } else if (event.gateway === "stripe_connect" || event.gateway === "mercadopago") {
      const pgProvider = event.gateway === "stripe_connect" ? "stripe" : "mercadopago";
      try {
        const pgOutcome = await persistWebhookClaimAndSettleToPg(env, injectedPg, {
          provider: pgProvider,
          externalEventId: `order_paid:${event.orderId}:${event.externalTxId}`,
          eventType: "order.paid",
          orderId: event.orderId,
          gatewayIntentId: event.externalTxId,
          paidAtIso: event.paidAt,
        });
        // HIGH-4 / HIGH-5: Multi-isolate idempotency + authoritative state check:
        // If already claimed OR PG17 did not settle (e.g. already expired/paid/wrong gateway), never mint tickets
        if (pgOutcome.persisted && (!pgOutcome.newlyClaimed || !pgOutcome.settled)) {
          return;
        }
      } catch (err) {
        if (!isLocalDev) {
          throw err;
        }
      }
    }
    await publishToQueueIfBound(env, "CAPI_QUEUE", {
      type: "purchase",
      orderId: event.orderId,
      eventId: event.eventId,
      organizationId: event.organizationId,
      buyerTotalCents: event.buyerTotalCents.toString(),
      occurredAtIso: event.paidAt,
    }).catch(() => undefined);
    const buyerName = event.buyerName ?? order?.buyerName ?? "Asistente";
    const buyerEmailNormalized = (event.buyerEmail ?? order?.buyerEmail ?? "guest@eventos.now")
      .trim()
      .toLowerCase();

    // AUD1-05 / AUD2-03: Resolver llave Ed25519 real (fail-closed fuera de dev/test si falta)
    const keyMaterial = await resolveEventSigningKeyMaterial(env);
    if (!keyMaterial) {
      throw new Error("SIGNING_KEY_UNAVAILABLE");
    }

    // Guard idempotente ante reintentos de webhook (ej. fallo transitorio en WORKFLOWS_SVC):
    // si la orden ya fue materializada en studioFinanceStore, reutilizar los boletos canónicos sin duplicar RP ni Staff.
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

      const persistenceMode = resolvePersistenceMode(env, injectedPg);
      const pgActive =
        persistenceMode === "hyperdrive_pg17" || persistenceMode === "injected_pg17";
      let orderItemsMap = orderItemIdsByOrder.get(event.orderId);
      let pgFulfillmentItems:
        | readonly {
            readonly orderItemId: string;
            readonly ticketTypeId: string;
            readonly ticketReleaseId: string;
            readonly inventoryUnitId: string | null;
            readonly quantity: number;
          }[]
        | null = null;
      if (pgActive && (!orderItemsMap || !hold || hold.items.length === 0)) {
        pgFulfillmentItems = await readPaidOrderItemsFromPg(env, injectedPg, event.orderId);
        if (pgFulfillmentItems && pgFulfillmentItems.length > 0) {
          const rebuilt = new Map<string, string>();
          for (const row of pgFulfillmentItems) {
            rebuilt.set(row.ticketReleaseId, row.orderItemId);
          }
          orderItemsMap = rebuilt;
          orderItemIdsByOrder.set(event.orderId, rebuilt);
        }
      }

      const ticketsToIssue: Array<{
        readonly releaseId: string;
        readonly ticketTypeId: string;
        readonly ticketTypeName: string;
        readonly kind: LineItemKind;
        readonly unitPriceCents: Cents;
        readonly inventoryUnitId?: string | null;
      }> = [];
      if (hold && hold.items.length > 0) {
        for (const item of hold.items) {
          for (let i = 0; i < item.qty; i += 1) {
            ticketsToIssue.push({
              releaseId: item.releaseId,
              ticketTypeId: item.ticketTypeId,
              ticketTypeName: item.name,
              kind: item.kind,
              unitPriceCents: item.unitPriceCents,
            });
          }
        }
      } else if (pgFulfillmentItems && pgFulfillmentItems.length > 0) {
        for (const row of pgFulfillmentItems) {
          for (let i = 0; i < row.quantity; i += 1) {
            ticketsToIssue.push({
              releaseId: row.ticketReleaseId,
              ticketTypeId: row.ticketTypeId,
              ticketTypeName: "Acceso General",
              kind: "general",
              unitPriceCents: event.buyerTotalCents,
              inventoryUnitId: row.inventoryUnitId,
            });
          }
        }
      } else {
        if (pgActive && !isLocalDev) {
          throw new Error("ORDER_ITEMS_NOT_FOUND_IN_PG");
        }
        const fallbackId = generateUuidV7();
        ticketsToIssue.push({
          releaseId: fallbackId,
          ticketTypeId: fallbackId,
          ticketTypeName: "Acceso General",
          kind: "general",
          unitPriceCents: event.buyerTotalCents,
        });
      }

      const buyerEmailMasked = maskEmailForStudio(buyerEmailNormalized);
      const methodMap: Record<string, "spei" | "card" | "apple_pay" | "google_pay" | "mp_wallet" | "free"> = {
        spei: "spei",
        card: "card",
        apple_pay: "apple_pay",
        google_pay: "google_pay",
        mercadopago: "mp_wallet",
        free: "free",
      };

      // 3. Registrar orden en Promoter Studio (`studio-events`) y sincronizar soldCount cross-channel (HIGH-4)
      const studioEvForSync = studioEventsStore.getEventByIdForOrg(
        event.organizationId,
        event.eventId,
      );
      if (studioEvForSync && ticketsToIssue.length > 0) {
        const deltaByTier = new Map<string, number>();
        for (const unit of ticketsToIssue) {
          deltaByTier.set(unit.releaseId, (deltaByTier.get(unit.releaseId) ?? 0) + 1);
        }
        studioEventsStore.saveEvent({
          ...studioEvForSync,
          updatedAt: event.paidAt,
          tiers: studioEvForSync.tiers.map((tier) => {
            const delta = deltaByTier.get(tier.id) ?? 0;
            if (delta === 0) return tier;
            const nextSold = Math.max(0, tier.soldCount + delta);
            const nextIssued = nextSold + tier.courtesiesCount;
            return {
              ...tier,
              soldCount: nextSold,
              status: nextIssued >= tier.capacity ? ("sold_out" as const) : tier.status,
              updatedAt: event.paidAt,
            };
          }),
        });
      }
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

      // 4. Emitir boletos canónicos firmados con Ed25519 real en studioFinanceStore, staffStore, waitlistResaleStore, walletsStore y meTickets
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
          activeKeyVersion: keyMaterial.keyVersion,
          publicKeysByVersion: { [keyMaterial.keyVersion]: keyMaterial.publicKeySpkiB64Url },
        });
        knownStaffEventIds.add(event.eventId);
      } else {
        staffStore.setEventPublicKey(
          event.eventId,
          keyMaterial.keyVersion,
          keyMaterial.publicKeySpkiB64Url,
        );
      }
      if (!waitlistResaleStore.getEvent(event.eventId)) {
        waitlistResaleStore.registerEvent({
          eventId: event.eventId,
          organizationId: event.organizationId,
          slug: hold?.eventSlug ?? eventInfo?.slug ?? `event-${event.eventId.slice(0, 8)}`,
          title: eventTitle,
          resaleMaxCapBps: 10_000,
          allowResale: true,
          allowTransfer: true,
          keyVersion: keyMaterial.keyVersion,
        });
      }

      const matchedAuthUser = authService.store.getUserByEmail(buyerEmailNormalized);
      const ownerUserId =
        event.buyerUserId ?? order?.buyerUserId ?? matchedAuthUser?.id ?? generateUuidV7();
      const paidAtMs = Date.parse(event.paidAt) || Date.now();
      const stripeAcct = onboardingStore.getPaymentAccount(event.organizationId, "stripe_connect");
      const financeTickets: FinanceTicketRecord[] = [];
      const canonicalAllocated: AllocatedOrderTicketRecord[] = [];

      for (let ticketIdx = 0; ticketIdx < ticketsToIssue.length; ticketIdx += 1) {
        const unit = ticketsToIssue[ticketIdx]!;
        const ticketId = generateUuidV7();
        const nonceBytes = generateQrNonce();
        const signedQr = await signTicketQr({
          ticketId,
          eventId: event.eventId,
          keyVersion: keyMaterial.keyVersion,
          privateKey: keyMaterial.privateKey,
          nonceBytes,
        });
        const qrNonceB64Url = signedQr.nonceB64Url;
        const pgOrderItemId = orderItemsMap?.get(unit.releaseId);
        if (pgActive && !pgOrderItemId && !isLocalDev) {
          throw new Error("ORDER_ITEMS_NOT_FOUND_IN_PG");
        }
        if (pgOrderItemId) {
          try {
            const issuedInPg = await persistIssuedTicketForPaidOrderToPg(env, injectedPg, {
              id: ticketId,
              orderId: event.orderId,
              orderItemId: pgOrderItemId,
              eventId: event.eventId,
              organizationId: event.organizationId,
              ticketTypeId: unit.ticketTypeId,
              ownerUserId,
              ...(unit.inventoryUnitId !== undefined
                ? { inventoryUnitId: unit.inventoryUnitId }
                : {}),
              serialCode: `${event.orderCode}-${String(ticketIdx + 1).padStart(2, "0")}`,
              holderName: buyerName,
              qrKeyVersion: keyMaterial.keyVersion,
              qrNonce: signedQr.nonceBytes,
              qrSignature: signedQr.signatureBytes,
            });
            if (!issuedInPg && !isLocalDev) {
              throw new Error("TICKET_ISSUANCE_REJECTED_IN_PG");
            }
          } catch (err) {
            if (!isLocalDev) {
              throw err;
            }
          }
        }
        const staffKind =
          unit.kind === "table"
            ? "table"
            : unit.kind === "seated"
              ? "seated"
              : unit.kind === "cortesia"
                ? "cortesia"
                : unit.kind === "addon"
                  ? "addon"
                  : "general";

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
            ticketTypeKind: staffKind,
            holderName: buyerName,
            status: "valid",
            keyVersion: keyMaterial.keyVersion,
          },
          paidAtMs,
        );
        waitlistResaleStore.seedTicket({
          ticketId,
          orderId: event.orderId,
          eventId: event.eventId,
          organizationId: event.organizationId,
          ownerUserId,
          ownerEmail: buyerEmailNormalized,
          holderName: buyerName,
          ticketTypeKind: unit.kind,
          tierName: unit.ticketTypeName,
          seatLabel: null,
          faceValueCents: unit.unitPriceCents,
          keyVersion: keyMaterial.keyVersion,
          qrNonceB64Url,
          qrPayload: signedQr.payload,
          status: "valid",
          createdAtMs: paidAtMs,
        });
        walletsStore.upsertTicket({
          ticketId,
          orderId: event.orderId,
          orderCode: event.orderCode,
          eventId: event.eventId,
          organizationId: event.organizationId,
          ownerUserId,
          eventTitle,
          venueName: "eventos.now",
          eventDateLabel: event.paidAt.slice(0, 16).replace("T", " · "),
          startsAtIso: event.paidAt,
          holderName: buyerName,
          tierName: unit.ticketTypeName,
          seatLabel: null,
          qrPayload: signedQr.payload,
          updatedAtMs: paidAtMs,
        });

        const allocatedRec: AllocatedOrderTicketRecord = {
          ticketId,
          orderId: event.orderId,
          orderCode: event.orderCode,
          eventId: event.eventId,
          organizationId: event.organizationId,
          eventTitle,
          releaseId: unit.releaseId,
          tierName: unit.ticketTypeName,
          kind: unit.kind,
          seatLabel: null,
          subtotalCents: toSafeNumber(unit.unitPriceCents),
          ownerUserId,
          ownerEmailNormalized: buyerEmailNormalized,
          holderName: buyerName,
          keyVersion: keyMaterial.keyVersion,
          qrNonceB64Url,
          qrPayload: signedQr.payload,
          status: "valid",
          issuedAtIso: event.paidAt,
          updatedAtIso: event.paidAt,
        };
        canonicalAllocated.push(allocatedRec);
        issuedTicketsById.set(ticketId, allocatedRec);
      }
      allocatedTicketsByOrder.set(event.orderId, canonicalAllocated);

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

    // 5. AUD1-05 / AUD2-03: Despachar OrderFulfillmentWorkflow vía WORKFLOWS_SVC pasando los `allocatedTickets` canónicos
    //    Fail-closed en entornos no-dev si WORKFLOWS_SVC.triggerOrderFulfillment no está enlazado (error reintentable).
    const workflowsSvc: unknown = env ? Reflect.get(env, "WORKFLOWS_SVC") : undefined;
    const triggerFn: unknown =
      workflowsSvc && typeof workflowsSvc === "object"
        ? Reflect.get(workflowsSvc, "triggerOrderFulfillment")
        : undefined;

    if (typeof triggerFn !== "function") {
      if (!isLocalDev) {
        throw new Error("WORKFLOWS_SVC_UNAVAILABLE");
      }
      return;
    }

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

    const canonicalTicketsForWorkflow = allocatedTicketsByOrder.get(event.orderId) ?? [];
    await (
      triggerFn as (payload: Record<string, unknown>) => Promise<{ readonly workflowId: string }>
    ).call(workflowsSvc, {
      orderId: event.orderId,
      eventId: event.eventId,
      eventTitle,
      orderCode: event.orderCode,
      provider: event.gateway,
      externalTxId: event.externalTxId,
      buyerEmail: buyerEmailNormalized,
      buyerName,
      currency: "MXN",
      totalCents: toSafeNumber(event.buyerTotalCents),
      items: fulfillmentItems,
      allocatedTickets: canonicalTicketsForWorkflow.map((t) => ({
        ticketId: t.ticketId,
        qrNonceB64Url: t.qrNonceB64Url,
        releaseId: t.releaseId,
        tierName: t.tierName,
        kind: t.kind,
        seatLabel: t.seatLabel,
      })),
    });
  };

  const handleWebhookDisputeOrRefund = async (
    input: {
      readonly orderId: string;
      readonly eventId: string;
      readonly organizationId: string;
      readonly provider: "stripe" | "mercadopago";
      readonly externalEventId: string;
      readonly status: "disputed" | "refunded";
      readonly reason: "chargeback_dispute" | "refund";
      readonly occurredAtIso: string;
    },
    env?: Env,
  ): Promise<void> => {
    const effectiveEnv = env ?? resolveBoundEnv();
    const isLocalDev = isLocalDevOrTestEnv(resolveEnvironmentName(effectiveEnv));
    try {
      await persistWebhookRevocationToPg(effectiveEnv, injectedPg, {
        provider: input.provider,
        externalEventId: `order_revoke:${input.orderId}:${input.externalEventId}`,
        eventType: input.status === "disputed" ? "order.disputed" : "order.refunded",
        orderId: input.orderId,
        targetStatus: input.status,
        occurredAtIso: input.occurredAtIso,
      });
    } catch (err) {
      if (!isLocalDev) {
        throw err;
      }
    }
    const revoked = studioFinanceStore.revokeOrderNonces({
      orgId: input.organizationId,
      orderId: input.orderId,
      reason: input.reason,
      actorUserId: "00000000-0000-7000-8000-000000000000",
      revokedAtIso: input.occurredAtIso,
    });
    const revokedMs = Date.parse(input.occurredAtIso) || Date.now();
    const ticketRevokedStatus = input.status === "disputed" ? "revoked" : "refunded";
    for (const rec of revoked) {
      staffStore.revokeTicketNonce(rec.eventId, rec.qrNonceB64Url, rec.reason, revokedMs);
      walletsStore.revokeTicket(rec.ticketId, rec.reason, revokedMs);
      waitlistResaleStore.revokeTicket(rec.ticketId, ticketRevokedStatus, revokedMs);
      updateIssuedTicketStatus(rec.ticketId, ticketRevokedStatus, revokedMs);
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

  const handleOrderDisputed = async (event: OrderDisputedEvent, env?: Env): Promise<void> => {
    await handleWebhookDisputeOrRefund(
      {
        orderId: event.orderId,
        eventId: event.eventId,
        organizationId: event.organizationId,
        provider: event.provider,
        externalEventId: event.externalEventId,
        status: "disputed",
        reason: "chargeback_dispute",
        occurredAtIso: event.disputedAt,
      },
      env,
    );
  };

  const handleOrderRefunded = async (event: OrderRefundedEvent, env?: Env): Promise<void> => {
    await handleWebhookDisputeOrRefund(
      {
        orderId: event.orderId,
        eventId: event.eventId,
        organizationId: event.organizationId,
        provider: event.provider,
        externalEventId: event.externalEventId,
        status: "refunded",
        reason: "refund",
        occurredAtIso: event.refundedAt,
      },
      env,
    );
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

    if (c.env) {
      await requestEnvStorage.run(c.env, () => next());
    } else {
      await next();
    }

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
      persistence: resolvePersistenceMode(c.env, injectedPg),
      seedDemoData,
      request_id: c.get("requestId"),
    }),
  );

  // Fail-closed persistence guard: in staging/production without HYPERDRIVE_WRITE, reject state-mutating calls with 503
  apiApp.use("/api/*", async (c, next) => {
    const method = c.req.method.toUpperCase();
    const path = new URL(c.req.url).pathname;
    const isMutating =
      method === "POST" ||
      method === "PUT" ||
      method === "PATCH" ||
      method === "DELETE" ||
      (method === "GET" && (path.startsWith("/api/v1/auth/oauth/") || path.endsWith("/callback")));
    if (
      enforceDbBindingInProd &&
      isMutating &&
      path !== "/api/v1/fees/simulate" &&
      resolvePersistenceMode(c.env, injectedPg) === "unconfigured"
    ) {
      return errorResponse(
        c,
        503,
        "DB_BINDING_MISSING",
        "Persistencia PostgreSQL (HYPERDRIVE_WRITE) no configurada para este entorno.",
        true,
      );
    }
    await next();
  });

  apiApp.get("/api/v1/me/summary", createMeSummaryHandler(authService));

  // AUD1-07 / HIGH-2: GET /api/v1/me/tickets — Boletos canónicos emitidos al usuario autenticado (Cache-Control: private, no-store)
  apiApp.get("/api/v1/me/tickets", requireAuth(authService), async (c) => {
    const user = c.get("authUser");
    if (!user) {
      return errorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
    }
    if (enforceDbBindingInProd && resolvePersistenceMode(c.env, injectedPg) === "unconfigured") {
      return errorResponse(
        c,
        503,
        "DB_BINDING_MISSING",
        "Persistencia PostgreSQL (HYPERDRIVE_WRITE) no configurada para este entorno.",
        true,
      );
    }

    let pgTickets: Awaited<ReturnType<typeof readUserTicketsFromPg>> = null;
    try {
      pgTickets = await readUserTicketsFromPg(c.env, injectedPg, user.id);
    } catch {
      if (!isLocalDevOrTestEnv(resolveEnvironmentName(c.env))) {
        return errorResponse(
          c,
          503,
          "DB_TEMPORARILY_UNAVAILABLE",
          "No se pudieron consultar tus boletos en este momento.",
          true,
        );
      }
    }

    // HIGH-2: When PG17 is active, PG17 is the SOLE authoritative source (never merge stale warm RAM over PG17!)
    if (pgTickets !== null) {
      const tickets = pgTickets
        .map((pgRec) => ({
          ticketId: pgRec.ticketId,
          orderId: pgRec.orderId,
          orderCode: pgRec.serialCode,
          eventId: pgRec.eventId,
          eventTitle: pgRec.eventTitle,
          tierName: pgRec.tierName,
          seatLabel: null as string | null,
          subtotalCents: pgRec.subtotalCents,
          holderName: pgRec.holderName,
          status: pgRec.status,
          keyVersion: pgRec.qrKeyVersion,
          qrNonce: pgRec.qrNonceB64Url,
          qrPayload: pgRec.qrPayload,
          issuedAtIso: pgRec.createdAtIso,
          updatedAtIso: pgRec.updatedAtIso,
        }))
        .sort((a, b) => b.issuedAtIso.localeCompare(a.issuedAtIso));
      c.header("Cache-Control", "private, no-store");
      return c.json({ tickets, total: tickets.length }, 200);
    }

    const normalizedEmail = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
    const byId = new Map<
      string,
      {
        readonly ticketId: string;
        readonly orderId: string;
        readonly orderCode: string | null;
        readonly eventId: string;
        readonly eventTitle: string;
        readonly tierName: string;
        readonly seatLabel: string | null;
        readonly subtotalCents: number;
        readonly holderName: string;
        readonly status: string;
        readonly keyVersion: number;
        readonly qrNonce: string;
        readonly qrPayload: string;
        readonly issuedAtIso: string;
        readonly updatedAtIso: string;
      }
    >();

    for (const rec of issuedTicketsById.values()) {
      if (
        (rec.ownerUserId !== null && rec.ownerUserId === user.id) ||
        (normalizedEmail !== null &&
          rec.ownerEmailNormalized !== null &&
          rec.ownerEmailNormalized === normalizedEmail)
      ) {
        byId.set(rec.ticketId, {
          ticketId: rec.ticketId,
          orderId: rec.orderId,
          orderCode: rec.orderCode,
          eventId: rec.eventId,
          eventTitle: rec.eventTitle,
          tierName: rec.tierName,
          seatLabel: rec.seatLabel,
          subtotalCents: rec.subtotalCents,
          holderName: rec.holderName,
          status: rec.status,
          keyVersion: rec.keyVersion,
          qrNonce: rec.qrNonceB64Url,
          qrPayload: rec.qrPayload,
          issuedAtIso: rec.issuedAtIso,
          updatedAtIso: rec.updatedAtIso,
        });
      }
    }

    const managedTickets = waitlistResaleStore.listTicketsByOwner({
      userId: user.id,
      emailNormalized: normalizedEmail,
    });
    for (const managed of managedTickets) {
      if (byId.has(managed.ticketId)) continue;
      const ev = waitlistResaleStore.getEvent(managed.eventId);
      const orderRec = checkoutStore.getOrderById(managed.orderId);
      byId.set(managed.ticketId, {
        ticketId: managed.ticketId,
        orderId: managed.orderId,
        orderCode: orderRec?.orderCode ?? null,
        eventId: managed.eventId,
        eventTitle: ev?.title ?? "Evento eventos.now",
        tierName: managed.tierName,
        seatLabel: managed.seatLabel,
        subtotalCents: toSafeNumber(managed.faceValueCents),
        holderName: managed.holderName,
        status: managed.status,
        keyVersion: managed.keyVersion,
        qrNonce: managed.qrNonceB64Url,
        qrPayload: managed.qrPayload,
        issuedAtIso: new Date(managed.createdAtMs).toISOString(),
        updatedAtIso: new Date(managed.updatedAtMs).toISOString(),
      });
    }

    const tickets = [...byId.values()].sort((a, b) =>
      b.issuedAtIso.localeCompare(a.issuedAtIso),
    );
    c.header("Cache-Control", "private, no-store");
    return c.json({ tickets, total: tickets.length }, 200);
  });

  apiApp.get("/.well-known/webauthn", createWellKnownWebAuthnHandler(authService));
  apiApp.route("/api/v1/auth", createAuthRoutes(authService));
  apiApp.route(
    "/api/v1",
    createRpsRoutes({
      authService,
      store: rpsStore,
      isPersistenceActive: (env) => {
        const mode = resolvePersistenceMode(env ?? resolveBoundEnv(), injectedPg);
        return mode === "hyperdrive_pg17" || mode === "injected_pg17";
      },
      onRpCreated: async (rp, ctx) => {
        await persistRpLinkToPg(ctx.env ?? resolveBoundEnv(), injectedPg, {
          userId: ctx.actorUserId,
          organizationId: rp.organizationId,
          id: rp.id,
          eventId: rp.eventId,
          code: rp.code,
          displayName: rp.displayName,
          commissionBps: rp.commissionBps,
        });
      },
      resolvePublicRpFromPersistence: async (code, env) => {
        const pgRp = await resolvePublicRpCodeFromPg(env ?? resolveBoundEnv(), injectedPg, code);
        if (!pgRp) return null;
        return {
          code: pgRp.code,
          orgSlug: pgRp.organizationSlug,
          eventSlug: pgRp.eventSlug,
          redirectPath: pgRp.eventSlug ? `/e/${pgRp.eventSlug}` : `/o/${pgRp.organizationSlug}`,
          cookieName: RP_COOKIE_NAME,
          maxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
        };
      },
      resolvePublicOrgFromPersistence: async (slug, env) => {
        const pgOrg = await resolvePublicOrgBySlugFromPg(env ?? resolveBoundEnv(), injectedPg, slug);
        if (!pgOrg) return null;
        return {
          id: pgOrg.id,
          slug: pgOrg.slug,
          name: pgOrg.displayName,
          city: "MX",
          citySlug: "cdmx",
          bio: pgOrg.bio ?? `${pgOrg.displayName} en eventos.now`,
          trustTier: pgOrg.trustTier === "tier_3" ? 3 : pgOrg.trustTier === "tier_2" ? 2 : 1,
          verifiedBadge: pgOrg.trustTier === "tier_2" || pgOrg.trustTier === "tier_3",
          socials: [],
          upcomingEvents: [],
          pastEventsCount: 0,
        };
      },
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
      paymentAdapter: options.paymentAdapter ?? createProductionPaymentOnboardingAdapter(resolveBoundEnv),
      kycAdapter: options.kycAdapter ?? createProductionKycVerifierAdapter(resolveBoundEnv),
      onOrganizationChanged: syncOrgCrossSlice,
      onPaymentAccountChanged: async (acct, ctx?: PaymentAccountChangedHookContext) => {
        checkoutStore.upsertPaymentAccount(acct);
        if (ctx?.actorUserId) {
          await persistPaymentAccountToPg(ctx.env ?? resolveBoundEnv(), injectedPg, {
            userId: ctx.actorUserId,
            id: acct.id,
            organizationId: acct.organizationId,
            provider: acct.provider,
            externalAccountId: acct.externalAccountId,
            oauthTokensEnc: acct.oauthTokensEnc,
            chargesEnabled: acct.chargesEnabled,
            payoutsEnabled: acct.payoutsEnabled,
            speiEnabled: acct.speiEnabled,
          });
        }
      },
      onPaymentAccountDeleted: async (orgId, provider, ctx) => {
        checkoutStore.deletePaymentAccount(orgId, provider);
        if (ctx?.actorUserId) {
          await deletePaymentAccountFromPg(ctx.env ?? resolveBoundEnv(), injectedPg, {
            userId: ctx.actorUserId,
            orgId,
            provider,
          });
        }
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
      authService,
      ...(options.stripeFetchImpl ? { stripeFetchImpl: options.stripeFetchImpl } : {}),
      extendHold: (holdId, newTtlSeconds, env) =>
        holdsController
          ? holdsController.extendHold(holdId, newTtlSeconds, env)
          : Promise.resolve({ extended: false, reason: "holds_unavailable" }),
      turnstileReplayStore,
      onOrderCreated: async ({ order, holdItems, env }) => {
        const effectiveEnv = env ?? resolveBoundEnv();
        const mode = resolvePersistenceMode(effectiveEnv, injectedPg);
        if (mode !== "hyperdrive_pg17" && mode !== "injected_pg17") return;
        const pgMethod =
          order.paymentMethod === "mercadopago"
            ? "mp_wallet"
            : order.paymentMethod;
        const pgStatus = order.status === "pending_spei" ? "awaiting_spei" : "pending";
        const pgRes = await persistCheckoutOrderToPg(effectiveEnv, injectedPg, {
          id: order.id,
          orderCode: order.orderCode,
          eventId: order.eventId,
          organizationId: order.organizationId,
          buyerUserId: order.buyerUserId ?? null,
          buyerName: order.buyerName,
          buyerEmail: order.buyerEmail,
          buyerPhoneE164: order.buyerPhoneE164,
          holdToken: order.holdId,
          status: pgStatus,
          gateway: order.gateway,
          paymentMethod: pgMethod,
          gatewayIntentId: order.gatewayIntentId,
          ticketSubtotalCents: BigInt(order.breakdown.subtotalCents),
          discountCents: BigInt(order.breakdown.discountCents),
          platformFeeCents: BigInt(order.breakdown.platformFeeCents),
          platformVatCents: BigInt(order.breakdown.platformVatCents),
          gatewayFeeCents: BigInt(order.breakdown.gatewayFeeCents),
          gatewayVatCents: BigInt(order.breakdown.gatewayVatCents),
          buyerTotalCents: order.buyerTotalCents,
          organizerNetCents: order.organizerNetCents,
          expiresAtIso: order.expiresAt,
          items: holdItems.map((item) => ({
            ticketTypeId: item.ticketTypeId,
            ticketReleaseId: item.releaseId,
            quantity: item.qty,
            unitPriceCents: item.unitPriceCents,
          })),
        });
        if (pgRes.persisted) {
          orderItemIdsByOrder.set(order.id, pgRes.orderItemIdsByReleaseId);
          return { buyerUserId: pgRes.buyerUserId };
        }
        return;
      },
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
  const workflowsExportDispatcher: ExportContainerDispatcher = {
    async runMassiveExport(input, env) {
      if (env) {
        const workflowsSvc: unknown = Reflect.get(env, "WORKFLOWS_SVC");
        const runExportFn: unknown =
          workflowsSvc && typeof workflowsSvc === "object"
            ? Reflect.get(workflowsSvc, "runMassiveExport")
            : undefined;
        if (typeof runExportFn === "function") {
          return (await (
            runExportFn as (payload: typeof input) => Promise<StudioExportJobDto>
          ).call(workflowsSvc, input));
        }
      }
      throw new Error("EXPORT_CONTAINER_UNAVAILABLE");
    },
  };
  apiApp.route(
    "/api/v1/studio",
    createStudioFinanceRoutes({
      authService,
      store: studioFinanceStore,
      exportDispatcher: workflowsExportDispatcher,
      onNoncesRevoked: (records) => {
        for (const rec of records) {
          const revokedMs = Date.parse(rec.revokedAtIso) || Date.now();
          const ticketStatus = rec.reason === "chargeback_dispute" ? "revoked" : "refunded";
          staffStore.revokeTicketNonce(rec.eventId, rec.qrNonceB64Url, rec.reason, revokedMs);
          walletsStore.revokeTicket(rec.ticketId, rec.reason, revokedMs);
          waitlistResaleStore.revokeTicket(rec.ticketId, ticketStatus, revokedMs);
          updateIssuedTicketStatus(rec.ticketId, ticketStatus, revokedMs);
        }
      },
      onOrderStatusChanged: async ({ orgId, orderId, actorUserId, status, refundedAtIso }) => {
        checkoutStore.transitionOrderStatus(orderId, status, { updatedAt: refundedAtIso });
        studioEventsStore.updateOrderStatus(
          orgId,
          orderId,
          status === "disputed" ? "cancelled" : "refunded",
        );
        // MEDIUM-1 / NEW-MEDIUM-1: Sincronizar reembolso iniciado desde studio-finance con Box Office + PG17 + aforo
        const boxOfficeVoid = studioBoxOfficeStore.markOrderVoidedExternally(
          orgId,
          orderId,
          `Reembolso ${status} vía Promoter Studio`,
          refundedAtIso,
        );
        if (boxOfficeVoid.voided && boxOfficeVoid.eventId && boxOfficeVoid.items) {
          const effectiveEnv = resolveBoundEnv();
          const mode = resolvePersistenceMode(effectiveEnv, injectedPg);
          if (actorUserId && (mode === "hyperdrive_pg17" || mode === "injected_pg17")) {
            await persistBoxOfficeVoidToPg(effectiveEnv, injectedPg, {
              actorUserId,
              organizationId: orgId,
              orderId,
              voidedAtIso: refundedAtIso,
            });
          }
          const evRec = studioEventsStore.getEventByIdForOrg(orgId, boxOfficeVoid.eventId);
          if (evRec) {
            const restoreByTier = new Map<string, number>();
            for (const item of boxOfficeVoid.items) {
              restoreByTier.set(item.tierId, (restoreByTier.get(item.tierId) ?? 0) + item.quantity);
            }
            studioEventsStore.saveEvent({
              ...evRec,
              updatedAt: refundedAtIso,
              tiers: evRec.tiers.map((tier) => {
                const restoreQty = restoreByTier.get(tier.id) ?? 0;
                if (restoreQty === 0) return tier;
                const nextSold = Math.max(0, tier.soldCount - restoreQty);
                const nextIssued = nextSold + tier.courtesiesCount;
                return {
                  ...tier,
                  soldCount: nextSold,
                  status:
                    nextIssued < tier.capacity && tier.status === "sold_out"
                      ? ("active" as const)
                      : tier.status,
                  updatedAt: refundedAtIso,
                };
              }),
            });
          }
          void holdsController
            ?.releaseDirectInventory(
              {
                eventId: boxOfficeVoid.eventId,
                items: boxOfficeVoid.items.map((item) => ({
                  releaseId: item.tierId,
                  qty: item.quantity,
                })),
              },
              resolveBoundEnv(),
            )
            .catch(() => undefined);
        } else {
          // Restaurar soldCount en studioEventsStore si fue orden online reembolsada
          const onlineTickets = allocatedTicketsByOrder.get(orderId);
          if (onlineTickets && onlineTickets.length > 0) {
            const firstTicket = onlineTickets[0]!;
            const evRec = studioEventsStore.getEventByIdForOrg(orgId, firstTicket.eventId);
            if (evRec) {
              const restoreByTier = new Map<string, number>();
              for (const t of onlineTickets) {
                restoreByTier.set(t.releaseId, (restoreByTier.get(t.releaseId) ?? 0) + 1);
              }
              studioEventsStore.saveEvent({
                ...evRec,
                updatedAt: refundedAtIso,
                tiers: evRec.tiers.map((tier) => {
                  const restoreQty = restoreByTier.get(tier.id) ?? 0;
                  if (restoreQty === 0) return tier;
                  const nextSold = Math.max(0, tier.soldCount - restoreQty);
                  const nextIssued = nextSold + tier.courtesiesCount;
                  return {
                    ...tier,
                    soldCount: nextSold,
                    status:
                      nextIssued < tier.capacity && tier.status === "sold_out"
                        ? ("active" as const)
                        : tier.status,
                    updatedAt: refundedAtIso,
                  };
                }),
              });
            }
          }
        }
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
    createStudioBoxOfficeRoutes({
      authService,
      studioEventsStore,
      store: studioBoxOfficeStore,
      resolveEventSigningKey: async (_eventId, env) => resolveEventSigningKeyMaterial(env),
      assertOrgCanEmitPaidBoxOffice: (orgId, orderTotalCents) => {
        const org =
          onboardingStore.getOrganizationById(orgId) ??
          authService.store.getOrganizationById(orgId);
        if (!org) {
          return {
            allowed: false,
            status: 404,
            code: "ORG_NOT_FOUND",
            message: "Organización no encontrada.",
          };
        }
        const status: unknown = Reflect.get(org, "status");
        if (status === "suspended" || org.trustTier === "suspended") {
          return {
            allowed: false,
            status: 403,
            code: "ORG_SUSPENDED",
            message: "La organización está suspendida y no puede emitir boletos.",
          };
        }
        if (orderTotalCents > 0n && org.trustTier === "tier_1") {
          return {
            allowed: false,
            status: 403,
            code: "TIER_PAYMENTS_LOCKED",
            message:
              "Completa tu KYC y conecta Stripe/Mercado Pago (Trust Tier 2) antes de emitir boletos de pago en taquilla.",
          };
        }
        return { allowed: true };
      },
      reserveAuthoritativeInventory: async (input, env) => {
        if (!holdsController) return { ok: true as const };
        const res = await holdsController.reserveDirectInventory(input, env ?? resolveBoundEnv());
        if (!res.ok) return { ok: false as const, code: res.code };
        return { ok: true as const };
      },
      releaseAuthoritativeInventory: async (input, env) => {
        if (!holdsController) return;
        await holdsController.releaseDirectInventory(input, env ?? resolveBoundEnv());
      },
      isAnyTicketCheckedIn: (eventId, ticketIds) =>
        ticketIds.some((ticketId) => staffStore.isTicketCheckedIn(eventId, ticketId)),
      onOrderIssued: async (ev, env) => {
        const effectiveEnv = env ?? resolveBoundEnv();
        const mode = resolvePersistenceMode(effectiveEnv, injectedPg);
        if (mode === "hyperdrive_pg17" || mode === "injected_pg17") {
          const evRecord = studioEventsStore.getEventByIdForOrg(ev.organizationId, ev.eventId);
          const priceByTierId = new Map<string, bigint>(
            (evRecord?.tiers ?? []).map((tier) => [tier.id, tier.priceCents]),
          );
          await persistBoxOfficeOrderToPg(effectiveEnv, injectedPg, {
            actorUserId: ev.actorUserId,
            organizationId: ev.organizationId,
            orderId: ev.orderId,
            orderCode: ev.orderCode,
            eventId: ev.eventId,
            buyerDisplayName: ev.buyerDisplayName,
            paymentMethod: ev.paymentMethod,
            totalCents: ev.totalCents,
            issuedAtIso: ev.issuedAtIso,
            tickets: ev.tickets.map((t) => ({
              ticketId: t.ticketId,
              tierId: t.tierId,
              holderName: t.holderName,
              keyVersion: t.keyVersion,
              qrPayload: t.qrPayload,
              unitPriceCents: priceByTierId.get(t.tierId) ?? 0n,
            })),
          });
        }

        const issuedMs = Date.parse(ev.issuedAtIso) || Date.now();
        studioEventsStore.recordOrder({
          id: ev.orderId,
          orderCode: ev.orderCode,
          organizationId: ev.organizationId,
          eventId: ev.eventId,
          eventTitle: ev.eventTitle,
          buyerDisplayName: ev.buyerDisplayName,
          buyerEmailMasked: "taquilla · presencial",
          status: "paid",
          method: ev.paymentMethod === "cash" ? "box_office_cash" : "box_office_tap",
          ticketsCount: ev.tickets.length,
          grossCents: ev.totalCents,
          organizerNetCents: ev.totalCents,
          rpCode: null,
          rpCommissionCents: ZERO_CENTS,
          createdAt: ev.issuedAtIso,
        });
        if (!studioFinanceStore.getEventForOrg(ev.organizationId, ev.eventId)) {
          studioFinanceStore.seedEvent({
            id: ev.eventId,
            organizationId: ev.organizationId,
            title: ev.eventTitle,
            status: "published",
            cancelledAtIso: null,
          });
        }
        if (!staffStore.getEvent(ev.eventId)) {
          staffStore.registerEvent({
            eventId: ev.eventId,
            organizationId: ev.organizationId,
            eventTitle: ev.eventTitle,
            activeKeyVersion: ev.keyVersion,
            publicKeysByVersion: { [ev.keyVersion]: ev.publicKeySpkiB64Url },
          });
          knownStaffEventIds.add(ev.eventId);
        } else {
          staffStore.setEventPublicKey(ev.eventId, ev.keyVersion, ev.publicKeySpkiB64Url);
        }

        const evRecord = studioEventsStore.getEventByIdForOrg(ev.organizationId, ev.eventId);
        const unitPriceByTierId = new Map<string, number>(
          (evRecord?.tiers ?? []).map((tier) => [tier.id, toSafeNumber(tier.priceCents)]),
        );
        const financeTickets: FinanceTicketRecord[] = [];
        for (const t of ev.tickets) {
          const staffKind =
            t.kind === "table"
              ? "table"
              : t.kind === "seated"
                ? "seated"
                : t.kind === "cortesia"
                  ? "cortesia"
                  : t.kind === "addon"
                    ? "addon"
                    : "general";
          staffStore.upsertTicket(
            ev.eventId,
            {
              ticketId: t.ticketId,
              qrNonce: t.qrNonce,
              ticketTypeKind: staffKind,
              holderName: t.holderName,
              seatLabel: t.seatOrUnitLabel,
              status: "valid",
              keyVersion: t.keyVersion,
            },
            issuedMs,
          );
          financeTickets.push({
            ticketId: t.ticketId,
            orderId: ev.orderId,
            eventId: ev.eventId,
            organizationId: ev.organizationId,
            qrNonceB64Url: t.qrNonce,
            status: "valid",
          });
          // HIGH-1: Boletos anónimos de taquilla JAMÁS se vinculan al cajero (`actorUserId`) ni a un correo compartido
          issuedTicketsById.set(t.ticketId, {
            ticketId: t.ticketId,
            orderId: ev.orderId,
            orderCode: ev.orderCode,
            eventId: ev.eventId,
            organizationId: ev.organizationId,
            eventTitle: ev.eventTitle,
            releaseId: t.tierId,
            tierName: t.tierName,
            kind: t.kind,
            seatLabel: t.seatOrUnitLabel,
            subtotalCents: unitPriceByTierId.get(t.tierId) ?? 0,
            ownerUserId: null,
            ownerEmailNormalized: null,
            holderName: t.holderName,
            keyVersion: t.keyVersion,
            qrNonceB64Url: t.qrNonce,
            qrPayload: t.qrPayload,
            status: "valid",
            issuedAtIso: ev.issuedAtIso,
            updatedAtIso: ev.issuedAtIso,
          });
        }
        studioFinanceStore.seedOrder(
          {
            id: ev.orderId,
            orderCode: ev.orderCode,
            organizationId: ev.organizationId,
            eventId: ev.eventId,
            eventTitle: ev.eventTitle,
            buyerDisplayName: ev.buyerDisplayName,
            buyerEmailMasked: "taquilla · presencial",
            provider: "free",
            externalPaymentId: `box_office:${ev.orderCode}`,
            stripeAccountId: null,
            paymentMethod: ev.paymentMethod === "cash" ? "box_office_cash" : "box_office_tap",
            status: "paid",
            paidAmountCents: ev.totalCents,
            organizerNetCents: ev.totalCents,
            platformFeeCents: ZERO_CENTS,
            rpCode: null,
            createdAtIso: ev.issuedAtIso,
            refundedAmountCents: ZERO_CENTS,
            refundedAtIso: null,
          },
          financeTickets,
        );
      },
      onOrderVoided: async (ev, env) => {
        const effectiveEnv = env ?? resolveBoundEnv();
        const mode = resolvePersistenceMode(effectiveEnv, injectedPg);
        if (mode === "hyperdrive_pg17" || mode === "injected_pg17") {
          await persistBoxOfficeVoidToPg(effectiveEnv, injectedPg, {
            actorUserId: ev.actorUserId,
            organizationId: ev.organizationId,
            orderId: ev.orderId,
            voidedAtIso: ev.voidedAtIso,
          });
        }
        const voidedMs = Date.parse(ev.voidedAtIso) || Date.now();
        for (const t of ev.revokedTickets) {
          staffStore.revokeTicketNonce(ev.eventId, t.qrNonce, "refund", voidedMs);
          walletsStore.revokeTicket(t.ticketId, "refund", voidedMs);
          waitlistResaleStore.revokeTicket(t.ticketId, "revoked", voidedMs);
          updateIssuedTicketStatus(t.ticketId, "revoked", voidedMs);
        }
        studioFinanceStore.revokeOrderNonces({
          orgId: ev.organizationId,
          orderId: ev.orderId,
          reason: "refund",
          actorUserId: ev.actorUserId,
          revokedAtIso: ev.voidedAtIso,
        });
        const financeOrder = studioFinanceStore.getOrderForOrg(ev.organizationId, ev.orderId);
        if (financeOrder) {
          studioFinanceStore.markOrderStatus({
            orgId: ev.organizationId,
            orderId: ev.orderId,
            status: "refunded",
            refundedAmountCents: financeOrder.paidAmountCents,
            refundedAtIso: ev.voidedAtIso,
          });
        }
        studioEventsStore.updateOrderStatus(ev.organizationId, ev.orderId, "cancelled");
      },
    }),
  );
  const crmRouter = createCrmRoutes({
    authService,
    store: crmStore,
  });
  apiApp.route("/api/v1/studio", crmRouter);
  apiApp.post(
    "/api/v1/crm/unsubscribe",
    createPublicCrmUnsubscribeHandler({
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
      onControllerReady: (ctrl) => {
        waitlistResaleController = ctrl;
      },
      resolveEventSigningKey: async (_eventId, env) => resolveEventSigningKeyMaterial(env),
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
        // AUD2-02: Registrar boleto hijo T2 bajo el orderId original en studioFinanceStore
        // para que un reembolso o disputa posterior revoque también al boleto transferido/revendido!
        studioFinanceStore.addTicketToOrder(ev.orderId, {
          ticketId: ev.newTicketId,
          orderId: ev.orderId,
          eventId: ev.eventId,
          organizationId: ev.organizationId,
          qrNonceB64Url: ev.newQrNonceB64Url,
          status: "valid",
        });
        updateIssuedTicketStatus(
          ev.oldTicketId,
          ev.reason === "transfer" ? "transferred" : "revoked",
          ev.revokedAtMs,
        );
        const parentTicket = issuedTicketsById.get(ev.oldTicketId);
        const orderRec = checkoutStore.getOrderById(ev.orderId);
        const evRecord = waitlistResaleStore.getEvent(ev.eventId);
        issuedTicketsById.set(ev.newTicketId, {
          ticketId: ev.newTicketId,
          orderId: ev.orderId,
          orderCode: parentTicket?.orderCode ?? orderRec?.orderCode ?? "EV-TRANSFER",
          eventId: ev.eventId,
          organizationId: ev.organizationId,
          eventTitle: parentTicket?.eventTitle ?? evRecord?.title ?? "Evento eventos.now",
          releaseId: parentTicket?.releaseId ?? ev.eventId,
          tierName: ev.tierName,
          kind: ev.ticketTypeKind,
          seatLabel: ev.seatLabel,
          subtotalCents: parentTicket?.subtotalCents ?? 0,
          ownerUserId: ev.newOwnerUserId,
          ownerEmailNormalized: ev.newOwnerEmailNormalized,
          holderName: ev.newHolderName,
          keyVersion: parentTicket?.keyVersion ?? 1,
          qrNonceB64Url: ev.newQrNonceB64Url,
          qrPayload: ev.newQrPayload,
          status: "valid",
          issuedAtIso: ev.revokedAtIso,
          updatedAtIso: ev.revokedAtIso,
        });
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

  // Asegurar llave Ed25519 real derivada para eventos Staff antes de servir auth/manifest/scans
  apiApp.use("/api/v1/staff/*", async (c, next) => {
    for (const eventId of knownStaffEventIds) {
      const ev = staffStore.getEvent(eventId);
      if (ev && Object.keys(ev.publicKeysByVersion).length === 0) {
        await ensureStaffEventPublicKey(eventId, c.env);
      }
    }
    await next();
  });
  apiApp.route(
    "/api/v1/staff",
    createStaffRoutes({
      store: staffStore,
      onTicketCheckedIn: (ev) => {
        waitlistResaleStore.markTicketCheckedIn(ev.ticketId, ev.scannedAtMs);
        updateIssuedTicketStatus(ev.ticketId, "checked_in", ev.scannedAtMs);
      },
    }),
  );
  apiApp.route(
    "/api/webhooks",
    createWebhookRoutes({
      store: checkoutStore,
      onboardingStore,
      onOrderPaid: handleOrderPaid,
      onOrderDisputed: handleOrderDisputed,
      onOrderRefunded: handleOrderRefunded,
      onResalePaymentSettled: async (ev, env) => {
        if (!waitlistResaleController) return { handled: false };
        const result = await waitlistResaleController.completeResalePurchaseFromWebhook({
          resaleOrderId: ev.resaleOrderId,
          receivedAmountCents: ev.receivedAmountCents,
          currency: ev.currency,
          paidAtMs: ev.paidAtMs,
          env,
        });
        if (!result.ok) {
          if (result.status === 404 && result.code === "RESALE_ORDER_NOT_FOUND") {
            return { handled: false };
          }
          return {
            handled: true,
            ok: false,
            status: result.status,
            code: result.code,
            message: result.message,
            retryable: result.retryable,
          };
        }
        return {
          handled: true,
          ok: true,
          listingId: result.listingId,
          newTicketId: result.newTicketId,
        };
      },
      onResalePaymentFailed: (ev) => {
        waitlistResaleController?.releaseResaleReservation({
          resaleOrderId: ev.resaleOrderId,
          reason:
            ev.reason === "expired"
              ? "expired"
              : ev.reason === "cancelled"
                ? "payment_cancelled"
                : "payment_failed",
          nowMs: ev.failedAtMs,
        });
      },
    }),
  );

  // Live PostgreSQL 17 catalog read endpoint (HYPERDRIVE_READ, zero NOW(), falls back cleanly in dev memory mode)
  apiApp.get("/api/v1/catalog/live", async (c) => {
    const citySlug = c.req.query("city")?.trim() || undefined;
    const categorySlug = c.req.query("category")?.trim() || undefined;
    const includePast = c.req.query("includePast") === "true";
    const pgRows = await readPublicCatalogFromPg(c.env, injectedPg, {
      ...(citySlug ? { citySlug } : {}),
      ...(categorySlug ? { categorySlug } : {}),
      includePast,
    });
    if (pgRows) {
      c.header("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
      return c.json({
        source: "postgresql_17",
        events: pgRows.map((row) => ({
          id: row.id,
          slug: row.slug,
          title: row.title,
          subtitle: row.subtitle,
          categorySlug: row.categorySlug,
          citySlug: row.citySlug,
          cityLabel: row.cityLabel,
          venueName: row.venueName,
          startsAtIso: row.startsAtIso,
          endsAtIso: row.endsAtIso,
          status: row.status,
          minPriceCents: Number(row.minPriceCents),
          organizer: {
            id: row.organizationId,
            slug: row.organizerSlug,
            name: row.organizerName,
            trustTier: row.organizerTrustTier,
          },
        })),
        total: pgRows.length,
      });
    }
    const fallback = queryCatalog({
      ...(citySlug ? { city: citySlug } : {}),
      ...(categorySlug ? { category: categorySlug } : {}),
      includePast,
    });
    c.header("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    return c.json({ source: "catalog_memory", events: fallback.events, total: fallback.events.length });
  });

  apiApp.route(
    "/api/v1/catalog",
    createCatalogRoutes({
      authService,
      resolveOrgSlug: (orgId) => {
        const org =
          authService.store.getOrganizationById(orgId) ??
          onboardingStore.getOrganizationById(orgId);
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
    studioBoxOfficeStore,
    staffStore,
    waitlistResaleStore,
    walletsStore,
    turnstileReplayStore,
  };
}

const cachedBundlesByEnv = new Map<string, ApiCoreAppBundle>();

/**
 * Inicialización diferida dentro del request handler (regla estricta de Cloudflare Workers:
 * prohibido invocar `crypto.getRandomValues` / `generateUuidV7` en global module scope).
 * Desactiva `seedDemoData` automáticamente fuera de `development`/`test`.
 */
function getDefaultBundle(env?: Env): ApiCoreAppBundle {
  const envName = resolveEnvironmentName(env);
  const existing = cachedBundlesByEnv.get(envName);
  if (existing) {
    return existing;
  }
  const isLocal = isLocalDevOrTestEnv(envName);
  const bundle = createApiCoreApp({
    seedDemoData: isLocal,
    enforceDbBindingInProd: !isLocal,
    boundEnv: env,
  });
  cachedBundlesByEnv.set(envName, bundle);
  return bundle;
}

export const app = {
  fetch(
    request: Request,
    env?: Env,
    executionCtx?: ExecutionContext,
  ): Response | Promise<Response> {
    return getDefaultBundle(env).app.fetch(request, env, executionCtx);
  },
};

export default class ApiCoreEntrypoint extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Response | Promise<Response> {
    return getDefaultBundle(this.env).app.fetch(request, this.env, this.ctx);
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
