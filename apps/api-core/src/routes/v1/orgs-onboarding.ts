/**
 * F1-004 (🔴 Tier Rojo — Seguridad y Finanzas B2B)
 * Onboarding Self-Serve B2B, máquina de estados Trust Tiers 1–3 y conexión no custodia
 * de Stripe Connect Express + Mercado Pago OAuth.
 *
 * Cumple RF-09, ADR-005, ADR-006, ADR-010 y docs/architecture/api-contracts.md §2.5:
 * - Creación self-serve en Tier 1 (`owner`) para usuarios verificados (bloquea shadow guests / email no verificado).
 * - Enforcement estricto de Trust Tiers (`assertOrgCanPublishEvent`):
 *   - Tier 1: eventos gratuitos (`maxPriceCents === 0`, `isPaid === false`) inmediatos; cualquier evento/checkout pagado -> `403 TIER_PAYMENTS_LOCKED`.
 *   - Tier 2: requiere KYC verificado + pasarela activa (`chargesEnabled && payoutsEnabled`), habilita cobro directo con tope abierto Tier 2 (`$150,000 MXN`).
 *   - Tier 3: promovido por historial verificado en servidor (`>=2` eventos, `>=70%` check-in, `<0.5%` disputas) o aprobación de admin de plataforma + `payoutsEnabled` + RFC MX válido; desbloquea dominios personalizados y límites ampliados.
 * - OAuth `state` firmado HMAC-SHA256 (`orgId`, `actorUserId`, `provider`, `nonce` single-use, TTL `<= 10m`) ligado a cookie `HttpOnly; Secure; SameSite=Lax`.
 * - Cifrado envelope WebCrypto `AES-256-GCM` + `HKDF-SHA-256` (salt 16B + IV aleatorio 96-bit) con AAD `${orgId}:${provider}:v1` (previene swap cross-tenant); fail-closed en `production` si falta `OAUTH_TOKEN_ENCRYPTION_KEY`.
 * - Registro obligatorio en `audit_logs` sin PII ni secretos.
 */

import {
  decodeBase64UrlStrict,
  e164PhoneSchema,
  encodeBase64Url,
  generateUuidV7,
  isValidUuid,
  nonNegativeIntCentsSchema,
  validateSlug,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import {
  emitSafeAuditLog,
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
  toArrayBufferCopy,
  utf8DecodeStrict,
  utf8Encode,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import {
  buildSetCookieHeader,
  extractClientIp,
  parseCookieHeader,
  resolveCookieDomain,
} from "../../auth/session";
import {
  authErrorResponse,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
  type TrustTier,
} from "../../auth/types";
import { requireAuth, requireOrgPermission } from "../../middleware/rbac";

export const PAYMENT_OAUTH_STATE_COOKIE_NAME = "ev_pay_oauth_state";
export const TIER_1_MAX_FREE_CAPACITY = 500;
export const TIER_2_OPEN_SALES_LIMIT_CENTS = 15_000_000n; // $150,000.00 MXN (PRD RF-09)

const PAYMENT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutos máximo
const STEP_UP_ADMIN_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutos
const ENVELOPE_VERSION = 1;
const HKDF_SALT_BYTES = 16;
const AES_GCM_IV_BYTES = 12; // 96 bits (estándar NIST SP 800-38D)
const AES_GCM_TAG_BYTES = 16; // 128 bits
const MIN_MASTER_KEY_BYTES = 32;
const HKDF_INFO_OAUTH_TOKENS = "eventos.now:oauth-tokens:aes-256-gcm:v1";

const ORG_DISPLAY_NAME_MIN = 2;
const ORG_DISPLAY_NAME_MAX = 100;
const ORG_SLUG_MIN = 3;
const ORG_SLUG_MAX = 64;
const ORG_BIO_MAX = 500;
const MX_RFC_REGEX = /^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$/;
const TAX_REGIME_CODE_REGEX = /^[0-9]{3}$/;

const ALLOWED_ORG_CATEGORIES = new Set<string>([
  "musica",
  "comedia",
  "networking",
  "teatro",
  "congresos",
  "festivales",
  "experiencias",
]);

const ALLOWED_MX_CITIES = new Set<string>([
  "cdmx",
  "guadalajara",
  "monterrey",
  "queretaro",
  "puebla",
  "tulum",
  "cancun",
  "merida",
  "playa-del-carmen",
  "oaxaca",
  "tijuana",
]);

const CREATE_ORG_KEYS = new Set([
  "displayName",
  "slug",
  "city",
  "category",
  "supportWhatsapp",
  "bio",
]);
const PUBLISH_EVENT_KEYS = new Set([
  "title",
  "maxPriceCents",
  "isPaid",
  "capacity",
  "estimatedOpenSalesCents",
  "intent",
]);
const SUBMIT_KYC_KEYS = new Set([
  "legalName",
  "rfc",
  "taxRegimeCode",
  "identityVerificationToken",
]);
const CONNECT_PAYMENT_KEYS = new Set(["provider", "returnPath"]);
const CALLBACK_PAYMENT_KEYS = new Set(["state", "code"]);
const PROMOTE_TIER3_KEYS = new Set(["mode", "reason"]);

export type PaymentGatewayProvider = "stripe_connect" | "mercadopago";
export type KycStatus = "none" | "pending" | "verified" | "rejected";

export interface OAuthTokenBundle {
  readonly accessToken: string;
  readonly refreshToken?: string | null | undefined;
  readonly tokenType?: string | undefined;
  readonly scope?: string | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly providerSecret?: string | null | undefined;
}

interface OrgHistoryMetrics {
  readonly completedEventsCount: number;
  readonly checkinRateBps: number; // 7000 = 70.00%
  readonly disputeRateBps: number; // 50 = 0.50%
}

export interface OnboardingOrganizationRecord {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly city: string;
  readonly category: string;
  readonly legalName: string | null;
  readonly rfc: string | null;
  readonly taxRegimeCode: string | null;
  readonly bio: string | null;
  readonly supportWhatsapp: string | null;
  readonly trustTier: TrustTier;
  readonly kycStatus: KycStatus;
  readonly kycProviderRef: string | null;
  readonly openSalesLimitCents: bigint;
  readonly defaultCurrency: "MXN";
  readonly historyMetrics: OrgHistoryMetrics;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredPaymentAccountRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly provider: PaymentGatewayProvider;
  readonly externalAccountId: string;
  readonly oauthTokensEnc: Uint8Array | null;
  readonly chargesEnabled: boolean;
  readonly payoutsEnabled: boolean;
  readonly speiEnabled: boolean;
  readonly country: string;
  readonly defaultCurrency: string;
  readonly expiresAt: string | null;
  readonly connectedAt: string;
  readonly updatedAt: string;
}

interface PaymentOAuthStateRecord {
  readonly nonce: string;
  readonly stateHash: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly provider: PaymentGatewayProvider;
  readonly returnPath: string;
  readonly expiresAtMs: number;
  readonly consumedAtMs: number | null;
}

interface PublishedOnboardingEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly title: string;
  readonly maxPriceCents: bigint;
  readonly isPaid: boolean;
  readonly capacity: number | null;
  readonly status: "published";
  readonly publishedAt: string;
}

export interface OnboardingStore {
  createOrganization(org: OnboardingOrganizationRecord): OnboardingOrganizationRecord;
  getOrganizationById(orgId: string): OnboardingOrganizationRecord | null;
  getOrganizationBySlug(slug: string): OnboardingOrganizationRecord | null;
  updateOrganization(
    orgId: string,
    patch: Partial<Omit<OnboardingOrganizationRecord, "id" | "createdAt">>,
  ): OnboardingOrganizationRecord | null;

  upsertPaymentAccount(account: StoredPaymentAccountRecord): StoredPaymentAccountRecord;
  getPaymentAccount(
    orgId: string,
    provider: PaymentGatewayProvider,
  ): StoredPaymentAccountRecord | null;
  listPaymentAccountsByOrg(orgId: string): readonly StoredPaymentAccountRecord[];
  deletePaymentAccount(orgId: string, provider: PaymentGatewayProvider): boolean;

  savePaymentOAuthState(record: PaymentOAuthStateRecord): void;
  consumePaymentOAuthStateAtomically(
    nonce: string,
    nowMs: number,
  ): PaymentOAuthStateRecord | null;

  savePublishedEvent(event: PublishedOnboardingEventRecord): PublishedOnboardingEventRecord;
  listPublishedEventsByOrg(orgId: string): readonly PublishedOnboardingEventRecord[];
}

interface PaymentConnectStartResult {
  readonly authorizationUrl: string;
}

export interface PaymentConnectCompleteResult {
  readonly externalAccountId: string;
  readonly chargesEnabled: boolean;
  readonly payoutsEnabled: boolean;
  readonly speiEnabled: boolean;
  readonly kycVerified: boolean;
  readonly country?: string | undefined;
  readonly defaultCurrency?: string | undefined;
  readonly tokens?: OAuthTokenBundle | undefined;
}

export interface PaymentOnboardingProviderAdapter {
  startConnect(input: {
    readonly orgId: string;
    readonly orgSlug: string;
    readonly provider: PaymentGatewayProvider;
    readonly state: string;
    readonly callbackUri: string;
    readonly returnPath: string;
  }): Promise<PaymentConnectStartResult>;

  completeConnect(input: {
    readonly orgId: string;
    readonly provider: PaymentGatewayProvider;
    readonly code: string;
    readonly callbackUri: string;
  }): Promise<PaymentConnectCompleteResult | null>;
}

export interface KycVerifierAdapter {
  verifyOrganizationKyc(input: {
    readonly orgId: string;
    readonly legalName: string;
    readonly rfc: string;
    readonly taxRegimeCode: string;
    readonly identityVerificationToken: string;
  }): Promise<{ readonly status: "verified" | "pending" | "rejected"; readonly providerRef: string }>;
}

export interface OrgChangedHookContext {
  readonly actorUserId: string;
  readonly memberId?: string | undefined;
  readonly isNew?: boolean | undefined;
  readonly env?: Env | undefined;
}

export interface PaymentAccountChangedHookContext {
  readonly actorUserId: string;
  readonly env?: Env | undefined;
}

export interface OrgsOnboardingRoutesOptions {
  readonly authService: AuthService;
  readonly store?: OnboardingStore | undefined;
  readonly paymentAdapter?: PaymentOnboardingProviderAdapter | undefined;
  readonly kycAdapter?: KycVerifierAdapter | undefined;
  readonly encryptionKeyOverride?: string | undefined;
  readonly platformAdminUserIds?: ReadonlySet<string> | undefined;
  readonly onOrganizationChanged?:
    | ((org: OnboardingOrganizationRecord, ctx?: OrgChangedHookContext) => void | Promise<void>)
    | undefined;
  readonly onPaymentAccountChanged?:
    | ((account: StoredPaymentAccountRecord, ctx?: PaymentAccountChangedHookContext) => void | Promise<void>)
    | undefined;
  readonly onPaymentAccountDeleted?:
    | ((
        orgId: string,
        provider: PaymentGatewayProvider,
        ctx?: PaymentAccountChangedHookContext,
      ) => void | Promise<void>)
    | undefined;
}

type PublishEventCapabilityResult =
  | {
      readonly allowed: true;
      readonly trustTier: Exclude<TrustTier, "suspended">;
      readonly mode: "free" | "paid";
      readonly unlimitedSales: boolean;
      readonly activeProviders: readonly PaymentGatewayProvider[];
    }
  | {
      readonly allowed: false;
      readonly status: 400 | 403;
      readonly code:
        | "VALIDATION_ERROR"
        | "ORG_SUSPENDED"
        | "TIER_PAYMENTS_LOCKED"
        | "TIER_CAPACITY_EXCEEDED"
        | "TIER_SALES_LIMIT_EXCEEDED";
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>> | undefined;
    };

interface AssertOrgCanPublishEventInput {
  readonly org: Pick<
    OnboardingOrganizationRecord,
    "id" | "trustTier" | "kycStatus" | "openSalesLimitCents"
  >;
  readonly paymentAccounts: readonly Pick<
    StoredPaymentAccountRecord,
    "organizationId" | "provider" | "chargesEnabled" | "payoutsEnabled"
  >[];
  readonly maxPriceCents: number | bigint;
  readonly isPaid?: boolean | undefined;
  readonly capacity?: number | undefined;
  readonly estimatedOpenSalesCents?: number | bigint | undefined;
}

interface SignedPaymentOAuthStatePayload {
  readonly v: 1;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly provider: PaymentGatewayProvider;
  readonly nonce: string;
  readonly iatMs: number;
  readonly expMs: number;
}

interface PublicPaymentAccountDto {
  readonly id: string;
  readonly provider: PaymentGatewayProvider;
  readonly connected: true;
  readonly accountId: string;
  readonly chargesEnabled: boolean;
  readonly payoutsEnabled: boolean;
  readonly speiEnabled: boolean;
  readonly country: string;
  readonly defaultCurrency: string;
  readonly expiresAt: string | null;
  readonly connectedAt: string;
  readonly updatedAt: string;
}

interface PublicOrganizationDto {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly city: string;
  readonly category: string;
  readonly trustTier: TrustTier;
  readonly kycStatus: KycStatus;
  readonly rfcRegistered: boolean;
  readonly openSalesLimitCents: number | null;
  readonly defaultCurrency: "MXN";
  readonly capabilities: {
    readonly canPublishFreeEvents: boolean;
    readonly canPublishPaidEvents: boolean;
    readonly canUseCustomDomains: boolean;
    readonly maxFreeEventCapacity: number | null;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
}

function isPaymentGatewayProvider(raw: unknown): raw is PaymentGatewayProvider {
  return raw === "stripe_connect" || raw === "mercadopago";
}

function randomCryptoBytes(length: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(length) || length < 1 || length > 1024) {
    throw new RangeError(`Longitud aleatoria inválida: ${length}`);
  }
  const out = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(out);
  return out;
}

function buildOAuthTokenAad(
  orgId: string,
  provider: PaymentGatewayProvider,
): Uint8Array<ArrayBuffer> {
  if (!isValidUuid(orgId)) {
    throw new RangeError("orgId debe ser un UUID válido para construir AAD.");
  }
  if (!isPaymentGatewayProvider(provider)) {
    throw new RangeError("Proveedor de pasarela inválido para construir AAD.");
  }
  return utf8Encode(`${orgId}:${provider}:v1`);
}

async function deriveAesGcmKey(
  masterKey: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const masterKeyBytes = utf8Encode(masterKey);
  if (masterKeyBytes.byteLength < MIN_MASTER_KEY_BYTES) {
    throw new RangeError(
      `OAUTH_TOKEN_ENCRYPTION_KEY debe tener al menos ${MIN_MASTER_KEY_BYTES} bytes de entropía.`,
    );
  }
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    masterKeyBytes,
    { name: "HKDF" },
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8Encode(HKDF_INFO_OAUTH_TOKENS),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Cifra un bundle de tokens OAuth/Connect con AES-256-GCM + HKDF-SHA-256 (salt 16B + IV 96-bit aleatorio)
 * y AAD estrictamente ligado a `${orgId}:${provider}:v1` (impide intercambio de ciphertext cross-tenant).
 */
export async function encryptOAuthTokenBundle(input: {
  readonly masterKey: string;
  readonly orgId: string;
  readonly provider: PaymentGatewayProvider;
  readonly bundle: OAuthTokenBundle;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof input.bundle.accessToken !== "string" || input.bundle.accessToken.trim().length === 0) {
    throw new RangeError("accessToken es obligatorio para cifrar el bundle OAuth.");
  }

  const aad = buildOAuthTokenAad(input.orgId, input.provider);
  const salt = randomCryptoBytes(HKDF_SALT_BYTES);
  const iv = randomCryptoBytes(AES_GCM_IV_BYTES);
  const key = await deriveAesGcmKey(input.masterKey, salt, "encrypt");

  const plaintext = utf8Encode(
    JSON.stringify({
      accessToken: input.bundle.accessToken,
      refreshToken: input.bundle.refreshToken ?? null,
      tokenType: input.bundle.tokenType ?? "Bearer",
      scope: input.bundle.scope ?? "",
      expiresAt: input.bundle.expiresAt ?? null,
      providerSecret: input.bundle.providerSecret ?? null,
    }),
  );

  const encryptedBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    plaintext,
  );
  const encryptedBytes = new Uint8Array(encryptedBuf);

  const envelope = new Uint8Array(
    new ArrayBuffer(1 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES + encryptedBytes.byteLength),
  );
  envelope[0] = ENVELOPE_VERSION;
  envelope.set(salt, 1);
  envelope.set(iv, 1 + HKDF_SALT_BYTES);
  envelope.set(encryptedBytes, 1 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES);
  return envelope;
}

/**
 * Descifra un envelope binario AES-256-GCM verificando integridad, versión y AAD `${orgId}:${provider}:v1`.
 * Falla de forma segura ante manipulación de bits o intercambio entre organizaciones/proveedores.
 */
export async function decryptOAuthTokenBundle(input: {
  readonly masterKey: string;
  readonly orgId: string;
  readonly provider: PaymentGatewayProvider;
  readonly ciphertext: Uint8Array;
}): Promise<OAuthTokenBundle> {
  const minEnvelopeBytes = 1 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES + 2;
  if (input.ciphertext.byteLength < minEnvelopeBytes) {
    throw new Error("Envelope cifrado de tokens OAuth truncado o inválido.");
  }
  if (input.ciphertext[0] !== ENVELOPE_VERSION) {
    throw new Error("Versión de envelope cifrado no soportada.");
  }

  const aad = buildOAuthTokenAad(input.orgId, input.provider);
  const salt = toArrayBufferCopy(input.ciphertext.subarray(1, 1 + HKDF_SALT_BYTES));
  const iv = toArrayBufferCopy(
    input.ciphertext.subarray(1 + HKDF_SALT_BYTES, 1 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES),
  );
  const encrypted = toArrayBufferCopy(
    input.ciphertext.subarray(1 + HKDF_SALT_BYTES + AES_GCM_IV_BYTES),
  );

  const key = await deriveAesGcmKey(input.masterKey, salt, "decrypt");
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    encrypted,
  );

  const decoded = utf8DecodeStrict(new Uint8Array(plainBuf));
  if (!decoded) {
    throw new Error("Payload descifrado no es UTF-8 válido.");
  }

  const parsed: unknown = JSON.parse(decoded);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Payload descifrado de tokens OAuth corrupto.");
  }

  const accessToken: unknown = Reflect.get(parsed, "accessToken");
  const refreshToken: unknown = Reflect.get(parsed, "refreshToken");
  const tokenType: unknown = Reflect.get(parsed, "tokenType");
  const scope: unknown = Reflect.get(parsed, "scope");
  const expiresAt: unknown = Reflect.get(parsed, "expiresAt");
  const providerSecret: unknown = Reflect.get(parsed, "providerSecret");

  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("accessToken ausente en el bundle descifrado.");
  }
  if (refreshToken !== undefined && refreshToken !== null && typeof refreshToken !== "string") {
    throw new Error("refreshToken inválido en el bundle descifrado.");
  }
  if (tokenType !== undefined && typeof tokenType !== "string") {
    throw new Error("tokenType inválido en el bundle descifrado.");
  }
  if (scope !== undefined && typeof scope !== "string") {
    throw new Error("scope inválido en el bundle descifrado.");
  }
  if (expiresAt !== undefined && expiresAt !== null && typeof expiresAt !== "string") {
    throw new Error("expiresAt inválido en el bundle descifrado.");
  }
  if (
    providerSecret !== undefined &&
    providerSecret !== null &&
    typeof providerSecret !== "string"
  ) {
    throw new Error("providerSecret inválido en el bundle descifrado.");
  }

  return {
    accessToken,
    refreshToken,
    tokenType,
    scope,
    expiresAt,
    providerSecret,
  };
}

function toSafeBigIntCents(value: number | bigint): bigint | null {
  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return BigInt(value);
}

function listActivePaymentProviders(
  orgId: string,
  paymentAccounts: readonly Pick<
    StoredPaymentAccountRecord,
    "organizationId" | "provider" | "chargesEnabled" | "payoutsEnabled"
  >[],
): readonly PaymentGatewayProvider[] {
  const providers: PaymentGatewayProvider[] = [];
  for (const acct of paymentAccounts) {
    if (acct.organizationId === orgId && acct.chargesEnabled && acct.payoutsEnabled) {
      providers.push(acct.provider);
    }
  }
  return providers;
}

/**
 * Guard autoritativo de Trust Tiers 1–3 para publicación de eventos y checkouts pagados (RF-09).
 * - Tier 1: permite eventos gratuitos (`maxPriceCents === 0`, `isPaid !== true`, tope 500 registros).
 * - Cualquier intento pagado (`maxPriceCents > 0` o `isPaid === true`) en Tier 1 o sin pasarela activa + KYC -> `403 TIER_PAYMENTS_LOCKED`.
 */
export function assertOrgCanPublishEvent(
  input: AssertOrgCanPublishEventInput,
): PublishEventCapabilityResult {
  const priceCents = toSafeBigIntCents(input.maxPriceCents);
  if (priceCents === null) {
    return {
      allowed: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "maxPriceCents debe ser un entero no negativo en centavos.",
    };
  }

  if (input.capacity !== undefined && (!Number.isSafeInteger(input.capacity) || input.capacity < 1)) {
    return {
      allowed: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "capacity debe ser un entero positivo.",
    };
  }

  let estimatedOpenSales: bigint | null = null;
  if (input.estimatedOpenSalesCents !== undefined) {
    estimatedOpenSales = toSafeBigIntCents(input.estimatedOpenSalesCents);
    if (estimatedOpenSales === null) {
      return {
        allowed: false,
        status: 400,
        code: "VALIDATION_ERROR",
        message: "estimatedOpenSalesCents debe ser un entero no negativo en centavos.",
      };
    }
  }

  if (input.org.trustTier === "suspended") {
    return {
      allowed: false,
      status: 403,
      code: "ORG_SUSPENDED",
      message: "Esta organización se encuentra suspendida y no puede publicar eventos.",
      details: { trust_tier: "suspended" },
    };
  }

  const activeProviders = listActivePaymentProviders(input.org.id, input.paymentAccounts);
  const effectiveIsPaid = input.isPaid === true || priceCents > 0n;

  if (!effectiveIsPaid) {
    if (
      input.org.trustTier === "tier_1" &&
      input.capacity !== undefined &&
      input.capacity > TIER_1_MAX_FREE_CAPACITY
    ) {
      return {
        allowed: false,
        status: 403,
        code: "TIER_CAPACITY_EXCEEDED",
        message: `Las cuentas en Tier 1 admiten hasta ${TIER_1_MAX_FREE_CAPACITY} registros gratuitos por evento.`,
        details: {
          trust_tier: input.org.trustTier,
          max_free_capacity: TIER_1_MAX_FREE_CAPACITY,
        },
      };
    }

    return {
      allowed: true,
      trustTier: input.org.trustTier,
      mode: "free",
      unlimitedSales: input.org.trustTier === "tier_3",
      activeProviders,
    };
  }

  // Evento o checkout de pago: estrictamente bloqueado en Tier 1 o sin pasarela activa + KYC verificado
  if (
    input.org.trustTier === "tier_1" ||
    input.org.kycStatus !== "verified" ||
    activeProviders.length === 0
  ) {
    return {
      allowed: false,
      status: 403,
      code: "TIER_PAYMENTS_LOCKED",
      message:
        "Tu organización está en Trust Tier 1 o sin pasarela verificada. Conecta Stripe Connect Express o Mercado Pago OAuth y completa KYC para cobrar boletos.",
      details: {
        trust_tier: input.org.trustTier,
        kyc_status: input.org.kycStatus,
        active_providers_count: activeProviders.length,
        required_tier: "tier_2",
      },
    };
  }

  if (
    input.org.trustTier === "tier_2" &&
    estimatedOpenSales !== null &&
    estimatedOpenSales > input.org.openSalesLimitCents
  ) {
    return {
      allowed: false,
      status: 403,
      code: "TIER_SALES_LIMIT_EXCEEDED",
      message:
        "El volumen estimado de ventas abiertas excede el límite monitoreado de Trust Tier 2.",
      details: {
        trust_tier: "tier_2",
        open_sales_limit_cents: Number(input.org.openSalesLimitCents),
      },
    };
  }

  return {
    allowed: true,
    trustTier: input.org.trustTier,
    mode: "paid",
    unlimitedSales: input.org.trustTier === "tier_3",
    activeProviders,
  };
}

class InMemoryOnboardingStore implements OnboardingStore {
  private readonly orgsById = new Map<string, OnboardingOrganizationRecord>();
  private readonly orgIdBySlug = new Map<string, string>();
  private readonly paymentAccounts = new Map<string, StoredPaymentAccountRecord>();
  private readonly oauthStatesByNonce = new Map<string, PaymentOAuthStateRecord>();
  private readonly publishedEventsByOrg = new Map<string, PublishedOnboardingEventRecord[]>();

  createOrganization(org: OnboardingOrganizationRecord): OnboardingOrganizationRecord {
    const slugKey = org.slug.toLowerCase();
    const normalized: OnboardingOrganizationRecord = {
      ...org,
      slug: slugKey,
    };
    this.orgsById.set(normalized.id, normalized);
    this.orgIdBySlug.set(slugKey, normalized.id);
    return normalized;
  }

  getOrganizationById(orgId: string): OnboardingOrganizationRecord | null {
    return this.orgsById.get(orgId) ?? null;
  }

  getOrganizationBySlug(slug: string): OnboardingOrganizationRecord | null {
    const id = this.orgIdBySlug.get(slug.trim().toLowerCase());
    if (!id) return null;
    return this.orgsById.get(id) ?? null;
  }

  updateOrganization(
    orgId: string,
    patch: Partial<Omit<OnboardingOrganizationRecord, "id" | "createdAt">>,
  ): OnboardingOrganizationRecord | null {
    const existing = this.orgsById.get(orgId);
    if (!existing) return null;
    const nextSlug = patch.slug ? patch.slug.toLowerCase() : existing.slug;
    if (nextSlug !== existing.slug) {
      this.orgIdBySlug.delete(existing.slug);
      this.orgIdBySlug.set(nextSlug, orgId);
    }
    const updated: OnboardingOrganizationRecord = {
      ...existing,
      ...patch,
      slug: nextSlug,
    };
    this.orgsById.set(orgId, updated);
    return updated;
  }

  upsertPaymentAccount(account: StoredPaymentAccountRecord): StoredPaymentAccountRecord {
    const copy: StoredPaymentAccountRecord = {
      ...account,
      oauthTokensEnc: account.oauthTokensEnc ? toArrayBufferCopy(account.oauthTokensEnc) : null,
    };
    this.paymentAccounts.set(`${copy.organizationId}:${copy.provider}`, copy);
    return copy;
  }

  getPaymentAccount(
    orgId: string,
    provider: PaymentGatewayProvider,
  ): StoredPaymentAccountRecord | null {
    return this.paymentAccounts.get(`${orgId}:${provider}`) ?? null;
  }

  listPaymentAccountsByOrg(orgId: string): readonly StoredPaymentAccountRecord[] {
    const out: StoredPaymentAccountRecord[] = [];
    for (const acct of this.paymentAccounts.values()) {
      if (acct.organizationId === orgId) out.push(acct);
    }
    return out;
  }

  deletePaymentAccount(orgId: string, provider: PaymentGatewayProvider): boolean {
    const key = `${orgId}:${provider}`;
    const existing = this.paymentAccounts.get(key);
    if (!existing) return false;
    // Borrar bytes cifrados en memoria al desconectar pasarela
    if (existing.oauthTokensEnc) {
      existing.oauthTokensEnc.fill(0);
    }
    return this.paymentAccounts.delete(key);
  }

  savePaymentOAuthState(record: PaymentOAuthStateRecord): void {
    const MAX_OAUTH_STATES = 5_000;
    if (this.oauthStatesByNonce.size >= MAX_OAUTH_STATES) {
      const nowMs = Date.now();
      for (const [nonce, existing] of this.oauthStatesByNonce.entries()) {
        if (existing.consumedAtMs !== null || existing.expiresAtMs <= nowMs) {
          this.oauthStatesByNonce.delete(nonce);
        }
      }
      while (this.oauthStatesByNonce.size >= MAX_OAUTH_STATES) {
        const oldest = this.oauthStatesByNonce.keys().next().value;
        if (oldest === undefined) break;
        this.oauthStatesByNonce.delete(oldest);
      }
    }
    this.oauthStatesByNonce.set(record.nonce, record);
  }

  consumePaymentOAuthStateAtomically(
    nonce: string,
    nowMs: number,
  ): PaymentOAuthStateRecord | null {
    const existing = this.oauthStatesByNonce.get(nonce);
    if (!existing) return null;
    if (existing.consumedAtMs !== null || nowMs > existing.expiresAtMs) {
      return null;
    }
    const consumed: PaymentOAuthStateRecord = {
      ...existing,
      consumedAtMs: nowMs,
    };
    this.oauthStatesByNonce.set(nonce, consumed);
    return consumed;
  }

  savePublishedEvent(event: PublishedOnboardingEventRecord): PublishedOnboardingEventRecord {
    const current = this.publishedEventsByOrg.get(event.organizationId) ?? [];
    current.push(event);
    this.publishedEventsByOrg.set(event.organizationId, current);
    return event;
  }

  listPublishedEventsByOrg(orgId: string): readonly PublishedOnboardingEventRecord[] {
    return [...(this.publishedEventsByOrg.get(orgId) ?? [])];
  }
}

export function createOnboardingStore(): OnboardingStore {
  return new InMemoryOnboardingStore();
}

function createFailClosedPaymentAdapter(): PaymentOnboardingProviderAdapter {
  return {
    async startConnect(input): Promise<PaymentConnectStartResult> {
      const params = new URLSearchParams({
        state: input.state,
        redirect_uri: input.callbackUri,
      });
      if (input.provider === "stripe_connect") {
        return {
          authorizationUrl: `https://connect.stripe.com/express/oauth/authorize?${params.toString()}`,
        };
      }
      return {
        authorizationUrl: `https://auth.mercadopago.com.mx/authorization?response_type=code&platform_id=mp&${params.toString()}`,
      };
    },
    async completeConnect(): Promise<PaymentConnectCompleteResult | null> {
      // Fail-closed cuando no hay adaptador real/inyectado de Stripe/MP
      return null;
    },
  };
}

function createFailClosedKycAdapter(): KycVerifierAdapter {
  return {
    async verifyOrganizationKyc(): Promise<{
      readonly status: "verified" | "pending" | "rejected";
      readonly providerRef: string;
    }> {
      return {
        status: "pending",
        providerRef: `kyc_pending_${generateUuidV7()}`,
      };
    },
  };
}

function sanitizeStudioReturnPath(raw: unknown): string {
  if (typeof raw !== "string") return "/onboarding";
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n\t]/.test(trimmed)
  ) {
    return "/onboarding";
  }
  return trimmed;
}

function ensureRequestId(c: Context<AuthAppEnv>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function isStepUpFresh(stepUpAtIso: string | null, nowMs: number): boolean {
  if (!stepUpAtIso) return false;
  const parsed = Date.parse(stepUpAtIso);
  if (Number.isNaN(parsed)) return false;
  return nowMs - parsed <= STEP_UP_ADMIN_MAX_AGE_MS && parsed <= nowMs + 60_000;
}

function toPublicPaymentAccountDto(account: StoredPaymentAccountRecord): PublicPaymentAccountDto {
  return {
    id: account.id,
    provider: account.provider,
    connected: true,
    accountId: account.externalAccountId,
    chargesEnabled: account.chargesEnabled,
    payoutsEnabled: account.payoutsEnabled,
    speiEnabled: account.speiEnabled,
    country: account.country,
    defaultCurrency: account.defaultCurrency,
    expiresAt: account.expiresAt,
    connectedAt: account.connectedAt,
    updatedAt: account.updatedAt,
  };
}

function toPublicOrganizationDto(
  org: OnboardingOrganizationRecord,
  paymentAccounts: readonly StoredPaymentAccountRecord[],
): PublicOrganizationDto {
  const activeProviders = listActivePaymentProviders(org.id, paymentAccounts);
  const canPublishFreeEvents = org.trustTier !== "suspended";
  const canPublishPaidEvents =
    (org.trustTier === "tier_2" || org.trustTier === "tier_3") &&
    org.kycStatus === "verified" &&
    activeProviders.length > 0;
  const canUseCustomDomains =
    org.trustTier === "tier_3" &&
    org.rfc !== null &&
    org.kycStatus === "verified" &&
    activeProviders.length > 0;

  return {
    id: org.id,
    slug: org.slug,
    displayName: org.displayName,
    city: org.city,
    category: org.category,
    trustTier: org.trustTier,
    kycStatus: org.kycStatus,
    rfcRegistered: org.rfc !== null,
    openSalesLimitCents:
      org.trustTier === "tier_3" ? null : Number(org.openSalesLimitCents),
    defaultCurrency: org.defaultCurrency,
    capabilities: {
      canPublishFreeEvents,
      canPublishPaidEvents,
      canUseCustomDomains,
      maxFreeEventCapacity:
        org.trustTier === "tier_1" ? TIER_1_MAX_FREE_CAPACITY : null,
    },
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
  };
}

async function signPaymentOAuthState(input: {
  readonly authSecret: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly provider: PaymentGatewayProvider;
  readonly nowMs: number;
}): Promise<{
  readonly state: string;
  readonly stateHash: string;
  readonly nonce: string;
  readonly cookieValue: string;
  readonly expiresAtMs: number;
}> {
  const nonce = randomBase64Url(24);
  const expiresAtMs = input.nowMs + PAYMENT_OAUTH_STATE_TTL_MS;
  const payload: SignedPaymentOAuthStatePayload = {
    v: 1,
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    provider: input.provider,
    nonce,
    iatMs: input.nowMs,
    expMs: expiresAtMs,
  };
  const payloadB64 = encodeBase64Url(utf8Encode(JSON.stringify(payload)));
  const mac = await hmacSha256Base64Url(input.authSecret, `payments_oauth_state:v1.${payloadB64}`);
  const state = `v1.${payloadB64}.${mac}`;
  const [cookieValue, stateHash] = await Promise.all([
    hmacSha256Base64Url(input.authSecret, `payments_oauth_cookie:${state}`),
    sha256Base64Url(state),
  ]);
  return { state, stateHash, nonce, cookieValue, expiresAtMs };
}

type VerifyStateResult =
  | { readonly ok: true; readonly payload: SignedPaymentOAuthStatePayload; readonly stateHash: string }
  | { readonly ok: false; readonly status: 400 | 403; readonly code: string; readonly message: string };

async function verifySignedPaymentOAuthState(input: {
  readonly authSecret: string;
  readonly rawState: string;
  readonly cookieHeader: string | null;
  readonly expectedOrgId: string;
  readonly expectedActorUserId: string;
  readonly expectedProvider: PaymentGatewayProvider;
  readonly nowMs: number;
}): Promise<VerifyStateResult> {
  const parts = input.rawState.split(".");
  if (parts.length !== 3) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Token de estado OAuth inválido o manipulado.",
    };
  }
  const [version, payloadB64, providedMac] = parts;
  if (version !== "v1" || !payloadB64 || !providedMac) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Token de estado OAuth inválido o manipulado.",
    };
  }

  const expectedMac = await hmacSha256Base64Url(
    input.authSecret,
    `payments_oauth_state:v1.${payloadB64}`,
  );
  const sigValid = await timingSafeEqualString(providedMac, expectedMac);
  if (!sigValid) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Firma de estado OAuth inválida.",
    };
  }

  // Verificar cookie HttpOnly; Secure; SameSite=Lax ligada criptográficamente al state
  const cookies = parseCookieHeader(input.cookieHeader);
  const providedCookie = cookies.get(PAYMENT_OAUTH_STATE_COOKIE_NAME);
  if (!providedCookie) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Cookie de protección CSRF OAuth ausente.",
    };
  }
  const expectedCookie = await hmacSha256Base64Url(
    input.authSecret,
    `payments_oauth_cookie:${input.rawState}`,
  );
  const cookieValid = await timingSafeEqualString(providedCookie, expectedCookie);
  if (!cookieValid) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Cookie de estado OAuth no coincide con la transacción.",
    };
  }

  const rawBytes = decodeBase64UrlStrict(payloadB64);
  if (!rawBytes) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Payload de estado OAuth corrupto.",
    };
  }
  const jsonText = utf8DecodeStrict(rawBytes);
  if (!jsonText) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Payload de estado OAuth corrupto.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Payload JSON de estado OAuth inválido.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Payload de estado OAuth inválido.",
    };
  }

  const v: unknown = Reflect.get(parsed, "v");
  const orgId: unknown = Reflect.get(parsed, "orgId");
  const actorUserId: unknown = Reflect.get(parsed, "actorUserId");
  const provider: unknown = Reflect.get(parsed, "provider");
  const nonce: unknown = Reflect.get(parsed, "nonce");
  const iatMs: unknown = Reflect.get(parsed, "iatMs");
  const expMs: unknown = Reflect.get(parsed, "expMs");

  if (
    v !== 1 ||
    typeof orgId !== "string" ||
    !isValidUuid(orgId) ||
    typeof actorUserId !== "string" ||
    !isValidUuid(actorUserId) ||
    !isPaymentGatewayProvider(provider) ||
    typeof nonce !== "string" ||
    nonce.length < 24 ||
    typeof iatMs !== "number" ||
    typeof expMs !== "number" ||
    !Number.isSafeInteger(iatMs) ||
    !Number.isSafeInteger(expMs) ||
    expMs <= iatMs ||
    expMs - iatMs > PAYMENT_OAUTH_STATE_TTL_MS
  ) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Campos del estado OAuth inválidos.",
    };
  }

  if (
    orgId !== input.expectedOrgId ||
    actorUserId !== input.expectedActorUserId ||
    provider !== input.expectedProvider
  ) {
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "El estado OAuth no corresponde a la organización, actor o pasarela solicitada.",
    };
  }

  if (input.nowMs > expMs || iatMs > input.nowMs + 60_000) {
    return {
      ok: false,
      status: 400,
      code: "OAUTH_STATE_EXPIRED",
      message: "La solicitud de conexión OAuth expiró. Inicia la conexión nuevamente.",
    };
  }

  const stateHash = await sha256Base64Url(input.rawState);
  return {
    ok: true,
    stateHash,
    payload: { v: 1, orgId, actorUserId, provider, nonce, iatMs, expMs },
  };
}

function evaluateAutoTier2Promotion(
  org: OnboardingOrganizationRecord,
  paymentAccounts: readonly StoredPaymentAccountRecord[],
): { readonly promoted: boolean; readonly nextTier: TrustTier; readonly nextLimitCents: bigint } {
  if (org.trustTier !== "tier_1") {
    return {
      promoted: false,
      nextTier: org.trustTier,
      nextLimitCents: org.openSalesLimitCents,
    };
  }
  const activeProviders = listActivePaymentProviders(org.id, paymentAccounts);
  if (org.kycStatus === "verified" && activeProviders.length > 0) {
    return {
      promoted: true,
      nextTier: "tier_2",
      nextLimitCents: TIER_2_OPEN_SALES_LIMIT_CENTS,
    };
  }
  return {
    promoted: false,
    nextTier: org.trustTier,
    nextLimitCents: org.openSalesLimitCents,
  };
}

function recordOnboardingAudit(input: {
  readonly authService: AuthService;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly diffJson: Readonly<Record<string, unknown>>;
  readonly ipAddress: string | null;
  readonly requestId: string;
  readonly nowMs: number;
  readonly outcome?: "allow" | "deny" | "error";
  readonly code?: string;
  readonly provider?: string;
}): void {
  const timestamp = new Date(input.nowMs).toISOString();
  input.authService.store.appendAuditLog({
    id: generateUuidV7(input.nowMs),
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    diffJson: input.diffJson,
    ipAddress: input.ipAddress,
    createdAt: timestamp,
  });
  emitSafeAuditLog({
    event: input.action,
    outcome: input.outcome ?? "allow",
    code: input.code,
    requestId: input.requestId,
    userId: input.actorUserId,
    organizationId: input.organizationId,
    provider: input.provider,
    timestamp,
  });
}

export function createOrgsOnboardingRoutes(
  options: OrgsOnboardingRoutesOptions,
): Hono<AuthAppEnv> {
  const { authService } = options;
  const store = options.store ?? createOnboardingStore();
  const paymentAdapter = options.paymentAdapter ?? createFailClosedPaymentAdapter();
  const kycAdapter = options.kycAdapter ?? createFailClosedKycAdapter();
  const platformAdminUserIds = options.platformAdminUserIds ?? new Set<string>();

  // Secreto efímero CSPRNG solo para dev/test sin OAUTH_TOKEN_ENCRYPTION_KEY;
  // en production SIEMPRE fail-closed.
  let devEphemeralEncryptionKey: string | null = null;
  const resolveEncryptionKey = (env: Env | undefined, environment: string): string | null => {
    const configured =
      options.encryptionKeyOverride ??
      readOptionalEnvValue(env, "OAUTH_TOKEN_ENCRYPTION_KEY");
    if (configured) {
      return utf8Encode(configured).byteLength >= MIN_MASTER_KEY_BYTES ? configured : null;
    }
    if (environment !== "development" && environment !== "test") {
      return null;
    }
    if (!devEphemeralEncryptionKey) {
      devEphemeralEncryptionKey = randomBase64Url(32);
    }
    return devEphemeralEncryptionKey;
  };

  const syncOrgToAuthStore = async (
    org: OnboardingOrganizationRecord,
    ctx?: OrgChangedHookContext,
  ): Promise<void> => {
    authService.store.upsertOrganization({
      id: org.id,
      slug: org.slug,
      displayName: org.displayName,
      trustTier: org.trustTier,
    });
    await options.onOrganizationChanged?.(org, ctx);
  };

  const router = new Hono<AuthAppEnv>();

  router.use("*", async (c, next) => {
    ensureRequestId(c);
    await next();
    if (!c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "private, no-store");
    }
  });

  // 1. POST /api/v1/orgs — Creación self-serve de organización en Trust Tier 1 (owner)
  router.post("/", requireAuth(authService, { requireVerifiedEmail: true }), async (c) => {
    const user = c.get("authUser");
    if (!user) {
      return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión requerida.", false);
    }

    const rateSlot = authService.store.consumeRateLimitSlot(
      `orgs:create:user:${user.id}`,
      20,
      15 * 60 * 1_000,
      authService.nowMs(),
    );
    if (!rateSlot.allowed) {
      c.header("Retry-After", String(rateSlot.retryAfterSeconds));
      return authErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        "Has creado demasiadas organizaciones recientemente. Espera unos minutos.",
        true,
        { retry_after_seconds: rateSlot.retryAfterSeconds },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, CREATE_ORG_KEYS);
    if (!body) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "El payload contiene campos no permitidos o malformados.",
        false,
      );
    }

    const rawDisplayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (
      rawDisplayName.length < ORG_DISPLAY_NAME_MIN ||
      rawDisplayName.length > ORG_DISPLAY_NAME_MAX
    ) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        `El nombre de la organización debe tener entre ${ORG_DISPLAY_NAME_MIN} y ${ORG_DISPLAY_NAME_MAX} caracteres.`,
        false,
        { field: "displayName" },
      );
    }

    const rawSlug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
    const slugCheck = validateSlug(rawSlug, { minLength: ORG_SLUG_MIN, maxLength: ORG_SLUG_MAX });
    if (!slugCheck.ok) {
      const reasonMessages: Record<typeof slugCheck.reason, string> = {
        too_short: `El slug debe tener al menos ${ORG_SLUG_MIN} caracteres.`,
        too_long: `El slug no puede superar ${ORG_SLUG_MAX} caracteres.`,
        invalid_chars: "El slug solo admite letras minúsculas, números y guiones medios.",
        reserved: "Ese slug está reservado por el sistema de eventos.now. Elige otro.",
      };
      return authErrorResponse(c, 400, "VALIDATION_ERROR", reasonMessages[slugCheck.reason], false, {
        field: "slug",
        reason: slugCheck.reason,
      });
    }

    const rawCity =
      typeof body.city === "string" ? body.city.trim().toLowerCase() : "cdmx";
    if (!ALLOWED_MX_CITIES.has(rawCity)) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Ciudad mexicana no reconocida en el catálogo de plazas.",
        false,
        { field: "city" },
      );
    }

    const rawCategory =
      typeof body.category === "string" ? body.category.trim().toLowerCase() : "musica";
    if (!ALLOWED_ORG_CATEGORIES.has(rawCategory)) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Categoría principal de eventos inválida.",
        false,
        { field: "category" },
      );
    }

    let supportWhatsapp: string | null = null;
    if (body.supportWhatsapp !== undefined && body.supportWhatsapp !== null && body.supportWhatsapp !== "") {
      if (typeof body.supportWhatsapp !== "string") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Teléfono de soporte inválido.",
          false,
          { field: "supportWhatsapp" },
        );
      }
      const phoneParsed = e164PhoneSchema.safeParse(body.supportWhatsapp.trim());
      if (!phoneParsed.success) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El WhatsApp de soporte debe usar formato internacional E.164 (ej. +525512345678).",
          false,
          { field: "supportWhatsapp" },
        );
      }
      supportWhatsapp = phoneParsed.data;
    }

    let bio: string | null = null;
    if (body.bio !== undefined && body.bio !== null) {
      if (typeof body.bio !== "string" || body.bio.trim().length > ORG_BIO_MAX) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `La descripción no puede superar ${ORG_BIO_MAX} caracteres.`,
          false,
          { field: "bio" },
        );
      }
      const trimmedBio = body.bio.trim();
      bio = trimmedBio.length > 0 ? trimmedBio : null;
    }

    if (store.getOrganizationBySlug(slugCheck.slug)) {
      return authErrorResponse(
        c,
        409,
        "ORG_SLUG_TAKEN",
        "Este enlace público ya pertenece a otra organización.",
        false,
        { field: "slug" },
      );
    }

    const nowMs = authService.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const orgId = generateUuidV7(nowMs);

    const createdOrg = store.createOrganization({
      id: orgId,
      slug: slugCheck.slug,
      displayName: rawDisplayName,
      city: rawCity,
      category: rawCategory,
      legalName: null,
      rfc: null,
      taxRegimeCode: null,
      bio,
      supportWhatsapp,
      trustTier: "tier_1",
      kycStatus: "none",
      kycProviderRef: null,
      openSalesLimitCents: 0n,
      defaultCurrency: "MXN",
      historyMetrics: {
        completedEventsCount: 0,
        checkinRateBps: 0,
        disputeRateBps: 0,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const memberId = generateUuidV7(nowMs);
    await syncOrgToAuthStore(createdOrg, {
      actorUserId: user.id,
      memberId,
      isNew: true,
      env: c.env,
    });
    const membership = authService.store.upsertMembership({
      id: memberId,
      organizationId: createdOrg.id,
      userId: user.id,
      role: "owner",
      createdAt: nowIso,
    });

    const cfg = authService.resolveConfig(c.env);
    recordOnboardingAudit({
      authService,
      organizationId: createdOrg.id,
      actorUserId: user.id,
      action: "org.created",
      entityType: "organization",
      entityId: createdOrg.id,
      diffJson: {
        slug: createdOrg.slug,
        trustTier: "tier_1",
        city: createdOrg.city,
        category: createdOrg.category,
        roleAssigned: "owner",
      },
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      requestId: c.get("requestId"),
      nowMs,
    });

    return c.json(
      {
        organization: toPublicOrganizationDto(createdOrg, []),
        membership: {
          id: membership.id,
          role: membership.role,
          organizationId: membership.organizationId,
        },
        paymentAccounts: [],
      },
      201,
    );
  });

  // 2. GET /api/v1/orgs/:orgId/onboarding — Estado sanitizado de onboarding y Trust Tiers
  router.get(
    "/:orgId/onboarding",
    requireOrgPermission(authService, { permission: "org:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const org = store.getOrganizationById(orgId);
      if (!org) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const accounts = store.listPaymentAccountsByOrg(orgId);
      const activeProviders = listActivePaymentProviders(orgId, accounts);
      const tier3HistoryReady =
        org.historyMetrics.completedEventsCount >= 2 &&
        org.historyMetrics.checkinRateBps >= 7000 &&
        org.historyMetrics.disputeRateBps < 50;

      return c.json(
        {
          organization: toPublicOrganizationDto(org, accounts),
          paymentAccounts: accounts.map(toPublicPaymentAccountDto),
          tierEligibility: {
            tier2Ready: org.kycStatus === "verified" && activeProviders.length > 0,
            tier3Ready:
              org.trustTier === "tier_2" &&
              org.kycStatus === "verified" &&
              org.rfc !== null &&
              activeProviders.length > 0 &&
              tier3HistoryReady,
            hasActivePayouts: activeProviders.length > 0,
            hasVerifiedKyc: org.kycStatus === "verified",
            hasMexicanRfc: org.rfc !== null,
            completedEventsCount: org.historyMetrics.completedEventsCount,
            checkinRateBps: org.historyMetrics.checkinRateBps,
            disputeRateBps: org.historyMetrics.disputeRateBps,
          },
        },
        200,
      );
    },
  );

  // 3. POST /api/v1/orgs/:orgId/events — Publicación/validación de eventos con enforcement de Trust Tiers
  router.post(
    "/:orgId/events",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const user = c.get("authUser");
      const org = store.getOrganizationById(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, PUBLISH_EVENT_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El payload del evento contiene campos no permitidos.",
          false,
        );
      }

      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length < 3 || title.length > 140) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El título del evento debe tener entre 3 y 140 caracteres.",
          false,
          { field: "title" },
        );
      }

      const priceParsed = nonNegativeIntCentsSchema.safeParse(body.maxPriceCents);
      if (!priceParsed.success) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "maxPriceCents debe ser un entero no negativo en centavos.",
          false,
          { field: "maxPriceCents" },
        );
      }

      if (body.isPaid !== undefined && typeof body.isPaid !== "boolean") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "isPaid debe ser booleano.",
          false,
          { field: "isPaid" },
        );
      }

      let capacity: number | undefined;
      if (body.capacity !== undefined) {
        if (typeof body.capacity !== "number" || !Number.isSafeInteger(body.capacity) || body.capacity < 1) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "capacity debe ser un entero positivo.",
            false,
            { field: "capacity" },
          );
        }
        capacity = body.capacity;
      }

      let estimatedOpenSalesCents: number | undefined;
      if (body.estimatedOpenSalesCents !== undefined) {
        const estParsed = nonNegativeIntCentsSchema.safeParse(body.estimatedOpenSalesCents);
        if (!estParsed.success) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "estimatedOpenSalesCents debe ser un entero no negativo en centavos.",
            false,
            { field: "estimatedOpenSalesCents" },
          );
        }
        estimatedOpenSalesCents = estParsed.data;
      }

      if (
        body.intent !== undefined &&
        body.intent !== "publish_event" &&
        body.intent !== "paid_checkout"
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "intent inválido para validación de publicación.",
          false,
          { field: "intent" },
        );
      }

      const accounts = store.listPaymentAccountsByOrg(orgId);
      const effectiveIsPaid = body.isPaid === true || body.intent === "paid_checkout" || priceParsed.data > 0;
      const check = assertOrgCanPublishEvent({
        org,
        paymentAccounts: accounts,
        maxPriceCents: priceParsed.data,
        isPaid: effectiveIsPaid,
        capacity,
        estimatedOpenSalesCents,
      });

      const cfg = authService.resolveConfig(c.env);
      const nowMs = authService.nowMs();

      if (!check.allowed) {
        recordOnboardingAudit({
          authService,
          organizationId: org.id,
          actorUserId: user.id,
          action: "org.event_publish_blocked",
          entityType: "event",
          entityId: org.id,
          diffJson: {
            code: check.code,
            trustTier: org.trustTier,
            isPaid: effectiveIsPaid,
            maxPriceCents: priceParsed.data,
          },
          ipAddress: extractClientIp(c.req.raw, cfg.environment),
          requestId: c.get("requestId"),
          nowMs,
          outcome: "deny",
          code: check.code,
        });
        return authErrorResponse(
          c,
          check.status,
          check.code,
          check.message,
          false,
          check.details ? { ...check.details } : undefined,
        );
      }

      const eventId = generateUuidV7(nowMs);
      const savedEvent = store.savePublishedEvent({
        id: eventId,
        organizationId: org.id,
        title,
        maxPriceCents: BigInt(priceParsed.data),
        isPaid: check.mode === "paid",
        capacity: capacity ?? null,
        status: "published",
        publishedAt: new Date(nowMs).toISOString(),
      });

      recordOnboardingAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "org.event_published",
        entityType: "event",
        entityId: savedEvent.id,
        diffJson: {
          trustTier: check.trustTier,
          mode: check.mode,
          maxPriceCents: priceParsed.data,
        },
        ipAddress: extractClientIp(c.req.raw, cfg.environment),
        requestId: c.get("requestId"),
        nowMs,
      });

      return c.json(
        {
          published: true,
          trustTier: check.trustTier,
          mode: check.mode,
          event: {
            id: savedEvent.id,
            organizationId: savedEvent.organizationId,
            title: savedEvent.title,
            maxPriceCents: Number(savedEvent.maxPriceCents),
            isPaid: savedEvent.isPaid,
            capacity: savedEvent.capacity,
            status: savedEvent.status,
            publishedAt: savedEvent.publishedAt,
          },
        },
        201,
      );
    },
  );

  // 4. POST /api/v1/orgs/:orgId/kyc — Registro fiscal MX (RFC) + verificación KYC (owner + Step-Up)
  router.post(
    "/:orgId/kyc",
    requireOrgPermission(authService, { permission: "payments:connect" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const user = c.get("authUser");
      const org = store.getOrganizationById(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      if (org.trustTier === "suspended") {
        return authErrorResponse(
          c,
          403,
          "ORG_SUSPENDED",
          "Las organizaciones suspendidas no pueden actualizar su verificación KYC.",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, SUBMIT_KYC_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El payload de KYC contiene campos no permitidos.",
          false,
        );
      }

      const legalName = typeof body.legalName === "string" ? body.legalName.trim() : "";
      const rfc = typeof body.rfc === "string" ? body.rfc.trim().toUpperCase() : "";
      const taxRegimeCode =
        typeof body.taxRegimeCode === "string" ? body.taxRegimeCode.trim() : "";
      const identityVerificationToken =
        typeof body.identityVerificationToken === "string"
          ? body.identityVerificationToken.trim()
          : "";

      if (legalName.length < 2 || legalName.length > 150) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Razón social inválida (2 a 150 caracteres).",
          false,
          { field: "legalName" },
        );
      }
      if (!MX_RFC_REGEX.test(rfc)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El RFC mexicano no cumple el formato oficial del SAT (12 o 13 caracteres).",
          false,
          { field: "rfc" },
        );
      }
      if (!TAX_REGIME_CODE_REGEX.test(taxRegimeCode)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Clave de régimen fiscal SAT inválida (3 dígitos, ej. 601 o 612).",
          false,
          { field: "taxRegimeCode" },
        );
      }
      if (identityVerificationToken.length < 8 || identityVerificationToken.length > 256) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Token de verificación KYC requerido.",
          false,
          { field: "identityVerificationToken" },
        );
      }

      let kycResult: { readonly status: "verified" | "pending" | "rejected"; readonly providerRef: string };
      try {
        kycResult = await kycAdapter.verifyOrganizationKyc({
          orgId: org.id,
          legalName,
          rfc,
          taxRegimeCode,
          identityVerificationToken,
        });
      } catch {
        return authErrorResponse(
          c,
          503,
          "KYC_UNAVAILABLE",
          "El proveedor de verificación KYC no respondió. Intenta nuevamente.",
          true,
        );
      }

      // Re-leer org tras el await externo para prevenir lost-update TOCTOU o revivir org suspendida
      const latestOrg = store.getOrganizationById(orgId);
      if (!latestOrg) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }
      if (latestOrg.trustTier === "suspended") {
        return authErrorResponse(
          c,
          403,
          "ORG_SUSPENDED",
          "Las organizaciones suspendidas no pueden actualizar su verificación KYC.",
          false,
        );
      }

      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const previousTier = latestOrg.trustTier;
      const accounts = store.listPaymentAccountsByOrg(latestOrg.id);

      const candidateOrg: OnboardingOrganizationRecord = {
        ...latestOrg,
        legalName,
        rfc,
        taxRegimeCode,
        kycStatus: kycResult.status,
        kycProviderRef: kycResult.providerRef,
        updatedAt: nowIso,
      };
      const promo = evaluateAutoTier2Promotion(candidateOrg, accounts);

      const updatedOrg = store.updateOrganization(latestOrg.id, {
        legalName,
        rfc,
        taxRegimeCode,
        kycStatus: kycResult.status,
        kycProviderRef: kycResult.providerRef,
        trustTier: promo.nextTier,
        openSalesLimitCents: promo.nextLimitCents,
        updatedAt: nowIso,
      });
      if (!updatedOrg) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }
      await syncOrgToAuthStore(updatedOrg, { actorUserId: user.id, isNew: false, env: c.env });

      const cfg = authService.resolveConfig(c.env);
      const ipAddress = extractClientIp(c.req.raw, cfg.environment);
      // Cero PII (ni RFC ni razón social ni token) en audit_logs
      recordOnboardingAudit({
        authService,
        organizationId: updatedOrg.id,
        actorUserId: user.id,
        action: "org.kyc_updated",
        entityType: "organization",
        entityId: updatedOrg.id,
        diffJson: {
          kycStatus: updatedOrg.kycStatus,
          rfcRegistered: true,
          taxRegimeCode,
        },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs,
      });

      if (promo.promoted) {
        recordOnboardingAudit({
          authService,
          organizationId: updatedOrg.id,
          actorUserId: user.id,
          action: "org.trust_tier_changed",
          entityType: "organization",
          entityId: updatedOrg.id,
          diffJson: {
            fromTier: previousTier,
            toTier: updatedOrg.trustTier,
            reason: "kyc_and_gateway_verified",
          },
          ipAddress,
          requestId: c.get("requestId"),
          nowMs,
        });
      }

      return c.json(
        {
          organization: toPublicOrganizationDto(updatedOrg, accounts),
          promotedToTier2: promo.promoted,
        },
        200,
      );
    },
  );

  // 5. POST /api/v1/orgs/:orgId/payments/connect — Inicio OAuth Stripe Connect Express / Mercado Pago (owner + Step-Up)
  router.post(
    "/:orgId/payments/connect",
    requireOrgPermission(authService, { permission: "payments:connect" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const user = c.get("authUser");
      const org = store.getOrganizationById(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      if (org.trustTier === "suspended") {
        return authErrorResponse(
          c,
          403,
          "ORG_SUSPENDED",
          "Las organizaciones suspendidas no pueden conectar pasarelas de pago.",
          false,
        );
      }

      const cfg = authService.resolveConfig(c.env);
      if (!cfg.authSecret) {
        return authErrorResponse(
          c,
          500,
          "AUTH_CONFIG_INVALID",
          "Configuración de firmado OAuth no disponible.",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, CONNECT_PAYMENT_KEYS);
      if (!body || !isPaymentGatewayProvider(body.provider)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Proveedor de pago inválido. Usa `stripe_connect` o `mercadopago`.",
          false,
          { field: "provider" },
        );
      }

      const provider = body.provider;
      const returnPath = sanitizeStudioReturnPath(body.returnPath);
      const nowMs = authService.nowMs();
      const signed = await signPaymentOAuthState({
        authSecret: cfg.authSecret,
        orgId: org.id,
        actorUserId: user.id,
        provider,
        nowMs,
      });

      store.savePaymentOAuthState({
        nonce: signed.nonce,
        stateHash: signed.stateHash,
        organizationId: org.id,
        actorUserId: user.id,
        provider,
        returnPath,
        expiresAtMs: signed.expiresAtMs,
        consumedAtMs: null,
      });

      const callbackUri = `${cfg.baseUrl.replace(/\/$/, "")}/api/v1/orgs/${org.id}/payments/${provider}/callback`;
      let started: PaymentConnectStartResult;
      try {
        started = await paymentAdapter.startConnect({
          orgId: org.id,
          orgSlug: org.slug,
          provider,
          state: signed.state,
          callbackUri,
          returnPath,
        });
      } catch {
        return authErrorResponse(
          c,
          502,
          "GATEWAY_OAUTH_FAILED",
          "No fue posible iniciar la vinculación con la pasarela de pago.",
          true,
        );
      }

      const cookieDomain = resolveCookieDomain(cfg.environment, cfg.cookieDomain);
      const stateCookieHeader = buildSetCookieHeader({
        name: PAYMENT_OAUTH_STATE_COOKIE_NAME,
        value: signed.cookieValue,
        maxAgeSeconds: Math.floor(PAYMENT_OAUTH_STATE_TTL_MS / 1000),
        sameSite: "Lax",
        ...(cookieDomain ? { cookieDomain } : {}),
      });
      c.header("Set-Cookie", stateCookieHeader);

      recordOnboardingAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "payments.connect_started",
        entityType: "payment_account",
        entityId: org.id,
        diffJson: {
          provider,
          ttlSeconds: Math.floor(PAYMENT_OAUTH_STATE_TTL_MS / 1000),
        },
        ipAddress: extractClientIp(c.req.raw, cfg.environment),
        requestId: c.get("requestId"),
        nowMs,
        provider,
      });

      return c.json(
        {
          provider,
          authorizationUrl: started.authorizationUrl,
          state: signed.state,
          expiresAt: new Date(signed.expiresAtMs).toISOString(),
          ttlSeconds: Math.floor(PAYMENT_OAUTH_STATE_TTL_MS / 1000),
          returnPath,
        },
        201,
      );
    },
  );

  // 6. GET/POST /api/v1/orgs/:orgId/payments/:provider/callback — Finalización OAuth cifrando tokens AES-256-GCM
  const handlePaymentCallback = async (c: Context<AuthAppEnv>): Promise<Response> => {
    const orgId = c.req.param("orgId");
    const rawProvider = c.req.param("provider");
    const user = c.get("authUser");
    const cfg = authService.resolveConfig(c.env);

    const cookieDomain = resolveCookieDomain(cfg.environment, cfg.cookieDomain);
    const clearStateCookieHeader = buildSetCookieHeader({
      name: PAYMENT_OAUTH_STATE_COOKIE_NAME,
      value: "",
      maxAgeSeconds: 0,
      sameSite: "Lax",
      ...(cookieDomain ? { cookieDomain } : {}),
    });

    if (!isPaymentGatewayProvider(rawProvider)) {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Proveedor de pasarela no soportado.", false);
    }

    if (!orgId || !isValidUuid(orgId)) {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Identificador de organización inválido.", false);
    }

    const org = store.getOrganizationById(orgId);
    if (!org || !user) {
      return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
    }

    if (org.trustTier === "suspended") {
      return authErrorResponse(
        c,
        403,
        "ORG_SUSPENDED",
        "Las organizaciones suspendidas no pueden completar conexión de pasarelas.",
        false,
      );
    }

    if (!cfg.authSecret) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de firmado OAuth no disponible.",
        false,
      );
    }

    let rawState = c.req.query("state");
    let rawCode = c.req.query("code");

    if (c.req.method === "POST") {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }
      const body = parseStrictJsonObject(rawBody, CALLBACK_PAYMENT_KEYS);
      if (!body || typeof body.state !== "string" || typeof body.code !== "string") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El callback OAuth requiere `state` y `code` válidos.",
          false,
        );
      }
      rawState = body.state;
      rawCode = body.code;
    }

    const state = rawState?.trim() ?? "";
    const code = rawCode?.trim() ?? "";
    if (state.length === 0 || code.length < 4 || code.length > 512) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Faltan parámetros requeridos (`state`, `code`) en el callback de pasarela.",
        false,
      );
    }

    // Limpiar cookie solo después de validar parámetros de entrada del callback
    c.header("Set-Cookie", clearStateCookieHeader);

    const nowMs = authService.nowMs();
    const ipAddress = extractClientIp(c.req.raw, cfg.environment);

    // 1. Verificar firma HMAC-SHA256, TTL <= 10m, cookie HttpOnly y binding (orgId, actorUserId, provider)
    const stateCheck = await verifySignedPaymentOAuthState({
      authSecret: cfg.authSecret,
      rawState: state,
      cookieHeader: c.req.header("Cookie") ?? null,
      expectedOrgId: org.id,
      expectedActorUserId: user.id,
      expectedProvider: rawProvider,
      nowMs,
    });
    if (!stateCheck.ok) {
      recordOnboardingAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "payments.oauth_state_rejected",
        entityType: "payment_account",
        entityId: org.id,
        diffJson: { provider: rawProvider, code: stateCheck.code },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs,
        outcome: "deny",
        code: stateCheck.code,
        provider: rawProvider,
      });
      return authErrorResponse(c, stateCheck.status, stateCheck.code, stateCheck.message, false);
    }

    // 2. Consumo atómico single-use del nonce (anti-replay)
    const consumedTx = store.consumePaymentOAuthStateAtomically(stateCheck.payload.nonce, nowMs);
    if (!consumedTx) {
      recordOnboardingAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "payments.oauth_state_replayed",
        entityType: "payment_account",
        entityId: org.id,
        diffJson: { provider: rawProvider, code: "OAUTH_STATE_REPLAYED" },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs,
        outcome: "deny",
        code: "OAUTH_STATE_REPLAYED",
        provider: rawProvider,
      });
      return authErrorResponse(
        c,
        400,
        "OAUTH_STATE_REPLAYED",
        "El estado OAuth ya fue utilizado o expiró.",
        false,
      );
    }

    const hashMatches = await timingSafeEqualString(consumedTx.stateHash, stateCheck.stateHash);
    if (
      !hashMatches ||
      consumedTx.organizationId !== org.id ||
      consumedTx.actorUserId !== user.id ||
      consumedTx.provider !== rawProvider
    ) {
      return authErrorResponse(
        c,
        403,
        "OAUTH_STATE_INVALID",
        "Estado OAuth inconsistente con la transacción registrada.",
        false,
      );
    }

    // 3. Fail-closed en producción si falta OAUTH_TOKEN_ENCRYPTION_KEY antes de intercambiar tokens
    const encryptionKey = resolveEncryptionKey(c.env, cfg.environment);
    if (!encryptionKey) {
      return authErrorResponse(
        c,
        500,
        "PAYMENT_ENCRYPTION_UNAVAILABLE",
        "Llave de cifrado OAuth no configurada en este entorno.",
        false,
      );
    }

    const callbackUri = `${cfg.baseUrl.replace(/\/$/, "")}/api/v1/orgs/${org.id}/payments/${rawProvider}/callback`;
    let completed: PaymentConnectCompleteResult | null;
    try {
      completed = await paymentAdapter.completeConnect({
        orgId: org.id,
        provider: rawProvider,
        code,
        callbackUri,
      });
    } catch {
      completed = null;
    }

    if (!completed || completed.externalAccountId.trim().length === 0) {
      return authErrorResponse(
        c,
        502,
        "GATEWAY_OAUTH_FAILED",
        "No fue posible completar la vinculación con la pasarela de pago.",
        true,
      );
    }

    // Mercado Pago OAuth siempre exige tokens para operar no custodio
    if (rawProvider === "mercadopago" && !completed.tokens?.accessToken) {
      return authErrorResponse(
        c,
        502,
        "GATEWAY_OAUTH_FAILED",
        "La respuesta de Mercado Pago OAuth no incluyó credenciales válidas.",
        true,
      );
    }

    let oauthTokensEnc: Uint8Array | null = null;
    if (completed.tokens) {
      oauthTokensEnc = await encryptOAuthTokenBundle({
        masterKey: encryptionKey,
        orgId: org.id,
        provider: rawProvider,
        bundle: completed.tokens,
      });
    }

    // Re-leer org tras los awaits externos (completeConnect + AES-GCM) para evitar lost-update TOCTOU y reactivación de org suspendida
    const latestOrg = store.getOrganizationById(org.id);
    if (!latestOrg) {
      return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
    }
    if (latestOrg.trustTier === "suspended") {
      return authErrorResponse(
        c,
        403,
        "ORG_SUSPENDED",
        "Las organizaciones suspendidas no pueden completar conexión de pasarelas.",
        false,
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const existingAcct = store.getPaymentAccount(latestOrg.id, rawProvider);
    const savedAccount = store.upsertPaymentAccount({
      id: existingAcct?.id ?? generateUuidV7(nowMs),
      organizationId: latestOrg.id,
      provider: rawProvider,
      externalAccountId: completed.externalAccountId.trim(),
      oauthTokensEnc,
      chargesEnabled: completed.chargesEnabled,
      payoutsEnabled: completed.payoutsEnabled,
      speiEnabled: completed.speiEnabled,
      country: (completed.country ?? "MX").slice(0, 2).toUpperCase(),
      defaultCurrency: (completed.defaultCurrency ?? "MXN").slice(0, 3).toUpperCase(),
      expiresAt: completed.tokens?.expiresAt ?? null,
      connectedAt: existingAcct?.connectedAt ?? nowIso,
      updatedAt: nowIso,
    });
    await options.onPaymentAccountChanged?.(savedAccount, { actorUserId: user.id, env: c.env });

    // Actualizar estado KYC cuando Stripe Connect Express confirma verificación completa
    const nextKycStatus: KycStatus =
      rawProvider === "stripe_connect" &&
      completed.kycVerified &&
      completed.chargesEnabled &&
      completed.payoutsEnabled
        ? "verified"
        : latestOrg.kycStatus;

    const accounts = store.listPaymentAccountsByOrg(latestOrg.id);
    const previousTier = latestOrg.trustTier;
    const candidateOrg: OnboardingOrganizationRecord = {
      ...latestOrg,
      kycStatus: nextKycStatus,
      updatedAt: nowIso,
    };
    const promo = evaluateAutoTier2Promotion(candidateOrg, accounts);

    const updatedOrg = store.updateOrganization(latestOrg.id, {
      kycStatus: nextKycStatus,
      trustTier: promo.nextTier,
      openSalesLimitCents: promo.nextLimitCents,
      updatedAt: nowIso,
    });
    if (!updatedOrg) {
      return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
    }
    await syncOrgToAuthStore(updatedOrg, { actorUserId: user.id, isNew: false, env: c.env });

    // Registro obligatorio en audit_logs (cero tokens, cero ciphertext, cero PII)
    recordOnboardingAudit({
      authService,
      organizationId: updatedOrg.id,
      actorUserId: user.id,
      action: "payments.connected",
      entityType: "payment_account",
      entityId: savedAccount.id,
      diffJson: {
        provider: savedAccount.provider,
        accountId: savedAccount.externalAccountId,
        chargesEnabled: savedAccount.chargesEnabled,
        payoutsEnabled: savedAccount.payoutsEnabled,
        speiEnabled: savedAccount.speiEnabled,
        hasEncryptedTokens: savedAccount.oauthTokensEnc !== null,
      },
      ipAddress,
      requestId: c.get("requestId"),
      nowMs,
      provider: savedAccount.provider,
    });

    if (promo.promoted) {
      recordOnboardingAudit({
        authService,
        organizationId: updatedOrg.id,
        actorUserId: user.id,
        action: "org.trust_tier_changed",
        entityType: "organization",
        entityId: updatedOrg.id,
        diffJson: {
          fromTier: previousTier,
          toTier: updatedOrg.trustTier,
          reason: `${savedAccount.provider}_connected`,
        },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs,
        provider: savedAccount.provider,
      });
    }

    return c.json(
      {
        connected: true,
        returnPath: consumedTx.returnPath,
        promotedToTier2: promo.promoted,
        organization: toPublicOrganizationDto(updatedOrg, accounts),
        paymentAccount: toPublicPaymentAccountDto(savedAccount),
      },
      200,
    );
  };

  router.post(
    "/:orgId/payments/:provider/callback",
    requireOrgPermission(authService, { permission: "payments:connect" }),
    handlePaymentCallback,
  );
  router.get(
    "/:orgId/payments/:provider/callback",
    requireOrgPermission(authService, { permission: "payments:connect" }),
    handlePaymentCallback,
  );

  // 7. DELETE /api/v1/orgs/:orgId/payments/:provider — Desconexión segura + re-evaluación de Trust Tier
  router.delete(
    "/:orgId/payments/:provider",
    requireOrgPermission(authService, { permission: "payments:connect" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const rawProvider = c.req.param("provider");
      const user = c.get("authUser");

      if (!isPaymentGatewayProvider(rawProvider)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Proveedor de pasarela inválido.", false);
      }

      const org = store.getOrganizationById(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const existing = store.getPaymentAccount(orgId, rawProvider);
      if (!existing) {
        return authErrorResponse(
          c,
          404,
          "PAYMENT_ACCOUNT_NOT_FOUND",
          "No existe una cuenta conectada para esta pasarela.",
          false,
        );
      }

      store.deletePaymentAccount(orgId, rawProvider);
      await options.onPaymentAccountDeleted?.(orgId, rawProvider, {
        actorUserId: user.id,
        env: c.env,
      });
      const remainingAccounts = store.listPaymentAccountsByOrg(orgId);
      const activeRemaining = listActivePaymentProviders(orgId, remainingAccounts);

      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const previousTier = org.trustTier;
      const shouldDemoteToTier1 =
        (org.trustTier === "tier_2" || org.trustTier === "tier_3") && activeRemaining.length === 0;

      const updatedOrg = store.updateOrganization(orgId, {
        ...(shouldDemoteToTier1 ? { trustTier: "tier_1", openSalesLimitCents: 0n } : {}),
        updatedAt: nowIso,
      });
      if (!updatedOrg) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }
      await syncOrgToAuthStore(updatedOrg, { actorUserId: user.id, isNew: false, env: c.env });

      const cfg = authService.resolveConfig(c.env);
      const ipAddress = extractClientIp(c.req.raw, cfg.environment);
      recordOnboardingAudit({
        authService,
        organizationId: updatedOrg.id,
        actorUserId: user.id,
        action: "payments.disconnected",
        entityType: "payment_account",
        entityId: existing.id,
        diffJson: {
          provider: rawProvider,
          accountId: existing.externalAccountId,
          remainingActiveProviders: activeRemaining.length,
        },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs,
        provider: rawProvider,
      });

      if (shouldDemoteToTier1) {
        recordOnboardingAudit({
          authService,
          organizationId: updatedOrg.id,
          actorUserId: user.id,
          action: "org.trust_tier_changed",
          entityType: "organization",
          entityId: updatedOrg.id,
          diffJson: {
            fromTier: previousTier,
            toTier: "tier_1",
            reason: "no_active_payment_gateway",
          },
          ipAddress,
          requestId: c.get("requestId"),
          nowMs,
        });
      }

      return c.json(
        {
          disconnected: true,
          provider: rawProvider,
          organization: toPublicOrganizationDto(updatedOrg, remainingAccounts),
          paymentAccounts: remainingAccounts.map(toPublicPaymentAccountDto),
        },
        200,
      );
    },
  );

  // 8. POST /api/v1/orgs/:orgId/trust-tier/promote-tier3 — Promoción Enterprise / Custom Domain (Tier 2 -> Tier 3)
  router.post(
    "/:orgId/trust-tier/promote-tier3",
    requireAuth(authService, { requireVerifiedEmail: true }),
    async (c) => {
      const orgId = c.req.param("orgId");
      if (!isValidUuid(orgId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Identificador de organización inválido.", false);
      }

      const user = c.get("authUser");
      const session = c.get("authSession");
      if (!user || !session) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión requerida.", false);
      }

      let requestedMode: "history_auto" | "admin_approved" = "history_auto";
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        let rawBody: unknown;
        try {
          rawBody = JSON.parse(rawText);
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
        }
        const body = parseStrictJsonObject(rawBody, PROMOTE_TIER3_KEYS);
        if (!body) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "El payload contiene campos no permitidos.",
            false,
          );
        }
        if (body.mode !== undefined) {
          if (body.mode !== "history_auto" && body.mode !== "admin_approved") {
            return authErrorResponse(
              c,
              400,
              "VALIDATION_ERROR",
              "Modo de promoción Tier 3 inválido.",
              false,
            );
          }
          requestedMode = body.mode;
        }
      }

      // Verificar autorización ANTES de consultar existencia de la org (previene oráculo 404 vs 403)
      const nowMs = authService.nowMs();
      const isPlatformAdmin = platformAdminUserIds.has(user.id);
      const membership = await authService.resolveOrgMembership(user.id, orgId, c.env);
      const isOrgOwner = membership?.role === "owner";

      if (requestedMode === "admin_approved") {
        if (!isPlatformAdmin) {
          return authErrorResponse(
            c,
            403,
            "RBAC_FORBIDDEN",
            "Solo un administrador autorizado de eventos.now puede aprobar manualmente Tier 3.",
            false,
          );
        }
        if (!isStepUpFresh(session.stepUpAt, nowMs)) {
          return authErrorResponse(
            c,
            403,
            "STEP_UP_REQUIRED",
            "La aprobación administrativa de Tier 3 requiere reautenticación reciente.",
            true,
          );
        }
      } else if (!isOrgOwner && !isPlatformAdmin) {
        return authErrorResponse(
          c,
          403,
          "RBAC_FORBIDDEN",
          "Solo el propietario de la organización o un administrador de plataforma puede solicitar Tier 3.",
          false,
        );
      }

      const org = store.getOrganizationById(orgId);
      if (!org) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      if (org.trustTier === "suspended") {
        return authErrorResponse(
          c,
          403,
          "ORG_SUSPENDED",
          "Una organización suspendida no puede promoverse a Tier 3.",
          false,
        );
      }

      const accounts = store.listPaymentAccountsByOrg(org.id);
      if (org.trustTier === "tier_3") {
        return c.json(
          {
            promoted: false,
            alreadyTier3: true,
            mode: requestedMode,
            organization: toPublicOrganizationDto(org, accounts),
          },
          200,
        );
      }
      const activeProviders = listActivePaymentProviders(org.id, accounts);
      const hasValidRfc = org.rfc !== null && MX_RFC_REGEX.test(org.rfc);
      const meetsHistoryThreshold =
        org.historyMetrics.completedEventsCount >= 2 &&
        org.historyMetrics.checkinRateBps >= 7000 &&
        org.historyMetrics.disputeRateBps < 50;

      const missingRequirements: string[] = [];
      if (org.trustTier !== "tier_2") {
        missingRequirements.push("tier_2_required");
      }
      if (org.kycStatus !== "verified") {
        missingRequirements.push("kyc_verified_required");
      }
      if (activeProviders.length === 0) {
        missingRequirements.push("payouts_enabled_required");
      }
      if (!hasValidRfc) {
        missingRequirements.push("mx_rfc_required");
      }
      if (requestedMode === "history_auto" && !meetsHistoryThreshold) {
        missingRequirements.push("verified_event_history_required");
      }

      if (missingRequirements.length > 0) {
        return authErrorResponse(
          c,
          403,
          "TIER_UPGRADE_REQUIREMENTS_NOT_MET",
          "La organización aún no cumple todos los requisitos fiscales, operativos y de pasarela para Trust Tier 3.",
          false,
          { missing_requirements: missingRequirements },
        );
      }

      const nowIso = new Date(nowMs).toISOString();
      const previousTier = org.trustTier;
      const updatedOrg = store.updateOrganization(org.id, {
        trustTier: "tier_3",
        updatedAt: nowIso,
      });
      if (!updatedOrg) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }
      await syncOrgToAuthStore(updatedOrg, { actorUserId: user.id, isNew: false, env: c.env });

      const cfg = authService.resolveConfig(c.env);
      recordOnboardingAudit({
        authService,
        organizationId: updatedOrg.id,
        actorUserId: user.id,
        action: "org.trust_tier_changed",
        entityType: "organization",
        entityId: updatedOrg.id,
        diffJson: {
          fromTier: previousTier,
          toTier: "tier_3",
          mode: requestedMode,
          customDomainsUnlocked: true,
        },
        ipAddress: extractClientIp(c.req.raw, cfg.environment),
        requestId: c.get("requestId"),
        nowMs,
      });

      return c.json(
        {
          promoted: true,
          mode: requestedMode,
          organization: toPublicOrganizationDto(updatedOrg, accounts),
        },
        200,
      );
    },
  );

  return router;
}
