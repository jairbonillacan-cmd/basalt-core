/**
 * F2-006 (🟡 Tier Amarillo) — CRM de Asistentes LFPDPPP (`/api/v1/studio/orgs/:orgId/crm/*` y `/api/v1/studio/crm/unsubscribe`).
 * Cumple RF-11, ADR-006, ADR-009 y ADR-010:
 * - Todas las rutas `/orgs/:orgId/crm/*` protegidas con `requireOrgPermission` (`orders:read` / `events:write`),
 *   aislamiento estricto multi-tenant por `organizationId` (`403 RBAC_FORBIDDEN` cross-tenant) y protección CSRF `Origin`.
 * - Modelo de consentimiento LFPDPPP estricto con alcance `(organizationId, contactId)` y clave única
 *   `(organizationId, emailNormalized)`.
 * - Garantía inviolable de supresión Opt-Out: si `optOutAtIso !== null` o el canal solicitado tiene `optIn === false`,
 *   el asistente JAMÁS puede incluirse en los destinatarios enviados (ni Email Resend ni WhatsApp Marketing),
 *   incluso bajo múltiples tags, filtros manuales o reintentos.
 * - Enlace público firmado HMAC-SHA256 `POST /crm/unsubscribe` verificado en tiempo constante (`timingSafeEqualString`)
 *   sin requerir sesión Studio (compatible con RFC 8058 `List-Unsubscribe=One-Click`).
 * - Créditos 100% enteros (`1` crédito por destinatario elegible, cero floats), deducción atómica síncrona
 *   anti-TOCTOU y deduplicación estricta por `Idempotency-Key` (cero doble cobro bajo `Promise.all` o replay).
 * - Adaptador saliente injectable Resend / WhatsApp con `AbortSignal.timeout(8_000)` y cabecera `List-Unsubscribe` + pie ARCO.
 * - `audit_logs` inmutables sin PII cruda (jamás email ni teléfono sin hashear en logs).
 */

import {
  cents,
  generateUuidV7,
  isValidUuid,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import {
  emitSafeAuditLog,
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { extractClientIp } from "../../auth/session";
import {
  authErrorResponse,
  isValidEmail,
  normalizeEmail,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
} from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
const TAG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEADER_CONTROL_CHAR_RE = /[\r\n\0]/;
const UNSUBSCRIBE_TOKEN_VERSION = "v1";
const UNSUBSCRIBE_TOKEN_MAX_AGE_SEC = 365 * 24 * 60 * 60;
const UNSUBSCRIBE_CLOCK_SKEW_SEC = 300;
const MIN_SIGNING_SECRET_BYTES = 32;
const OUTBOUND_TIMEOUT_MS = 8_000;
const MAX_COMPLETED_CAMPAIGNS = 10_000;
const MAX_TAGS_FILTER = 20;
const MAX_CONTACT_IDS_FILTER = 500;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const TEXT_ENCODER = new TextEncoder();

const SEED_SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";

type CrmConsentSource =
  | "checkout_opt_in"
  | "waitlist_opt_in"
  | "organizer_import_verified"
  | "arco_revoked";

export type CrmCampaignChannel = "email_resend" | "whatsapp_marketing";

type CrmCampaignStatus = "sent" | "partial_failure" | "suppressed" | "failed";

type CrmAuditAction =
  | "crm.contact_opt_out"
  | "crm.unsubscribe_public_arco"
  | "crm.campaign_dispatched";

const OPT_OUT_BODY_KEYS = new Set<string>(["contactId", "email", "reason"]);
const UNSUBSCRIBE_BODY_KEYS = new Set<string>(["token"]);
const CREATE_CAMPAIGN_BODY_KEYS = new Set<string>([
  "channel",
  "subject",
  "body",
  "tags",
  "minOrders",
  "citySlug",
  "contactIds",
]);

const ALLOWED_CAMPAIGN_CHANNELS = new Set<CrmCampaignChannel>([
  "email_resend",
  "whatsapp_marketing",
]);

export interface CrmContactRecord {
  readonly contactId: string;
  readonly organizationId: string;
  readonly fullName: string;
  readonly emailNormalized: string;
  readonly phoneE164: string | null;
  readonly marketingEmailOptIn: boolean;
  readonly marketingWhatsappOptIn: boolean;
  readonly optOutAtIso: string | null;
  readonly consentSource: CrmConsentSource;
  readonly consentRecordedAtIso: string;
  readonly tags: readonly string[];
  readonly totalSpentCents: Cents;
  readonly ordersCount: number;
  readonly lastEventTitle: string | null;
  readonly citySlug: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

interface CrmContactDto {
  readonly contactId: string;
  readonly organizationId: string;
  readonly fullName: string;
  readonly emailMasked: string;
  readonly phoneMasked: string | null;
  readonly marketingEmailOptIn: boolean;
  readonly marketingWhatsappOptIn: boolean;
  readonly optOutAtIso: string | null;
  readonly isSuppressed: boolean;
  readonly consentSource: CrmConsentSource;
  readonly consentRecordedAtIso: string;
  readonly tags: readonly string[];
  readonly totalSpentCents: number;
  readonly ordersCount: number;
  readonly lastEventTitle: string | null;
  readonly citySlug: string | null;
}

interface CrmAudienceSummaryDto {
  readonly totalContacts: number;
  readonly emailOptInCount: number;
  readonly whatsappOptInCount: number;
  readonly suppressedCount: number;
  readonly emailCreditsBalance: number;
  readonly whatsappCreditsBalance: number;
}

export interface CrmAudienceListResponseDto {
  readonly organizationId: string;
  readonly summary: CrmAudienceSummaryDto;
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly totalItems: number;
    readonly totalPages: number;
  };
  readonly contacts: readonly CrmContactDto[];
}

interface CrmOrgCreditsBalance {
  readonly emailCredits: number;
  readonly whatsappCredits: number;
}

interface CrmCampaignSegment {
  readonly tags: readonly string[];
  readonly minOrders: number;
  readonly citySlug: string | null;
  readonly contactIds: readonly string[];
}

interface CrmCampaignRecord {
  readonly campaignId: string;
  readonly organizationId: string;
  readonly channel: CrmCampaignChannel;
  readonly subject: string;
  readonly segment: CrmCampaignSegment;
  readonly eligibleCount: number;
  readonly sentCount: number;
  readonly failedCount: number;
  readonly suppressedCount: number;
  readonly creditsCharged: number;
  readonly status: CrmCampaignStatus;
  readonly createdByUserId: string;
  readonly createdAtIso: string;
  readonly completedAtIso: string;
}

export interface CrmCampaignCreateResponseDto extends CrmCampaignRecord {
  readonly creditsRemaining: number;
  readonly auditLogId: string;
  readonly idempotentReplay: boolean;
}

export interface CrmOptOutResponseDto {
  readonly organizationId: string;
  readonly contactId: string;
  readonly marketingEmailOptIn: false;
  readonly marketingWhatsappOptIn: false;
  readonly optOutAtIso: string;
  readonly alreadyOptedOut: boolean;
  readonly auditLogId: string;
}

interface CrmAuditLogRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly actorUserId: string | null;
  readonly action: CrmAuditAction;
  readonly entityType: "crm_contact" | "crm_campaign";
  readonly entityId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAtIso: string;
}

export interface CrmEmailDispatchPayload {
  readonly campaignId: string;
  readonly organizationId: string;
  readonly contactId: string;
  readonly toEmail: string;
  readonly subject: string;
  readonly textBody: string;
  readonly headers: {
    readonly "List-Unsubscribe": string;
    readonly "List-Unsubscribe-Post": "List-Unsubscribe=One-Click";
  };
  readonly unsubscribeUrl: string;
  readonly signal: AbortSignal;
}

export interface CrmWhatsappDispatchPayload {
  readonly campaignId: string;
  readonly organizationId: string;
  readonly contactId: string;
  readonly toPhoneE164: string;
  readonly templateName: string;
  readonly textBody: string;
  readonly arcoOptOutFooter: string;
  readonly unsubscribeUrl: string;
  readonly signal: AbortSignal;
}

interface CrmDispatchResult {
  readonly ok: boolean;
  readonly providerMessageId?: string | undefined;
  readonly errorCode?: string | undefined;
}

export interface CrmDeliveryAdapter {
  sendEmailResend(payload: CrmEmailDispatchPayload): Promise<CrmDispatchResult>;
  sendWhatsappMarketing(payload: CrmWhatsappDispatchPayload): Promise<CrmDispatchResult>;
}

export interface CrmStore {
  upsertContact(contact: CrmContactRecord): CrmContactRecord;
  listContactsByOrg(orgId: string): readonly CrmContactRecord[];
  getContactByIdForOrg(orgId: string, contactId: string): CrmContactRecord | null;
  getContactByEmailForOrg(orgId: string, emailNormalized: string): CrmContactRecord | null;
  optOutContactForOrg(input: {
    readonly orgId: string;
    readonly contactId: string;
    readonly optOutAtIso: string;
  }): { readonly contact: CrmContactRecord; readonly alreadyOptedOut: boolean } | null;
  getCreditsForOrg(orgId: string): CrmOrgCreditsBalance;
  setCreditsForOrg(orgId: string, credits: CrmOrgCreditsBalance): CrmOrgCreditsBalance;
  deductCreditsAtomic(
    orgId: string,
    channel: CrmCampaignChannel,
    amount: number,
  ):
    | { readonly ok: true; readonly remaining: number }
    | { readonly ok: false; readonly available: number };
  refundCreditsAtomic(orgId: string, channel: CrmCampaignChannel, amount: number): number;
  saveCampaign(campaign: CrmCampaignRecord): CrmCampaignRecord;
  listCampaignsByOrg(orgId: string): readonly CrmCampaignRecord[];
  appendAuditLog(entry: CrmAuditLogRecord): CrmAuditLogRecord;
  listAuditLogsByOrg(orgId: string): readonly CrmAuditLogRecord[];
}

export interface CrmRoutesOptions {
  readonly authService: AuthService;
  readonly store?: CrmStore | undefined;
  readonly deliveryAdapter?: CrmDeliveryAdapter | undefined;
  readonly unsubscribeSecretOverride?: string | undefined;
  readonly publicApiOrigin?: string | undefined;
  readonly now?: (() => number) | undefined;
}

interface CompletedIdempotencyEntry<T> {
  readonly fingerprint: string;
  readonly response: T;
}

interface InFlightIdempotencyEntry<T> {
  readonly fingerprint: string;
  readonly promise: Promise<T>;
}

function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase();
}

function maskEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const atIdx = normalized.indexOf("@");
  if (atIdx <= 0) return "***";
  const local = normalized.slice(0, atIdx);
  const domain = normalized.slice(atIdx + 1);
  return `${local[0] ?? "*"}***@${domain}`;
}

function maskPhoneE164(phone: string | null): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  if (trimmed.length < 6) return "***";
  return `${trimmed.slice(0, 3)}******${trimmed.slice(-4)}`;
}

/**
 * Invariante inviolable LFPDPPP: un contacto con revocación ARCO (`optOutAtIso !== null`)
 * o con `optIn === false` en el canal solicitado JAMÁS es elegible para envío marketing.
 */
export function isContactSuppressed(contact: CrmContactRecord): boolean {
  return (
    contact.optOutAtIso !== null ||
    (!contact.marketingEmailOptIn && !contact.marketingWhatsappOptIn)
  );
}

export function isContactEligibleForChannel(
  contact: CrmContactRecord,
  channel: CrmCampaignChannel,
): boolean {
  if (contact.optOutAtIso !== null) return false;
  if (channel === "email_resend") {
    return contact.marketingEmailOptIn === true && isValidEmail(contact.emailNormalized);
  }
  return (
    contact.marketingWhatsappOptIn === true &&
    contact.phoneE164 !== null &&
    E164_PHONE_RE.test(contact.phoneE164)
  );
}

function toContactDto(contact: CrmContactRecord): CrmContactDto {
  return {
    contactId: contact.contactId,
    organizationId: contact.organizationId,
    fullName: contact.fullName,
    emailMasked: maskEmail(contact.emailNormalized),
    phoneMasked: maskPhoneE164(contact.phoneE164),
    marketingEmailOptIn: contact.optOutAtIso === null && contact.marketingEmailOptIn,
    marketingWhatsappOptIn: contact.optOutAtIso === null && contact.marketingWhatsappOptIn,
    optOutAtIso: contact.optOutAtIso,
    isSuppressed: isContactSuppressed(contact),
    consentSource: contact.consentSource,
    consentRecordedAtIso: contact.consentRecordedAtIso,
    tags: contact.tags,
    totalSpentCents: toSafeNumber(contact.totalSpentCents),
    ordersCount: contact.ordersCount,
    lastEventTitle: contact.lastEventTitle,
    citySlug: contact.citySlug,
  };
}

function buildAudienceSummary(
  contacts: readonly CrmContactRecord[],
  credits: CrmOrgCreditsBalance,
): CrmAudienceSummaryDto {
  let emailOptInCount = 0;
  let whatsappOptInCount = 0;
  let suppressedCount = 0;

  for (const contact of contacts) {
    if (isContactEligibleForChannel(contact, "email_resend")) {
      emailOptInCount += 1;
    }
    if (isContactEligibleForChannel(contact, "whatsapp_marketing")) {
      whatsappOptInCount += 1;
    }
    if (isContactSuppressed(contact)) {
      suppressedCount += 1;
    }
  }

  return {
    totalContacts: contacts.length,
    emailOptInCount,
    whatsappOptInCount,
    suppressedCount,
    emailCreditsBalance: credits.emailCredits,
    whatsappCreditsBalance: credits.whatsappCredits,
  };
}

/**
 * Evaluador puro de audiencia para una campaña multi-tenant con supresión LFPDPPP estricta.
 * Deduplica destinatarios incluso si coinciden con múltiples tags o filtros manuales.
 */
function evaluateCampaignRecipients(input: {
  readonly orgId: string;
  readonly contacts: readonly CrmContactRecord[];
  readonly channel: CrmCampaignChannel;
  readonly segment: CrmCampaignSegment;
}): {
  readonly eligible: readonly CrmContactRecord[];
  readonly suppressedCount: number;
} {
  const tagSet = new Set(input.segment.tags);
  const contactIdSet = new Set(input.segment.contactIds);
  const eligible: CrmContactRecord[] = [];
  const seenContactIds = new Set<string>();
  const seenDestinations = new Set<string>();
  let suppressedCount = 0;

  for (const contact of input.contacts) {
    // Defensa en profundidad multi-tenant: jamás procesar un contacto de otra organización
    if (contact.organizationId !== input.orgId) continue;
    if (seenContactIds.has(contact.contactId)) continue;

    if (contact.ordersCount < input.segment.minOrders) continue;
    if (input.segment.citySlug && contact.citySlug !== input.segment.citySlug) continue;
    if (contactIdSet.size > 0 && !contactIdSet.has(contact.contactId)) continue;
    if (tagSet.size > 0 && !contact.tags.some((tag) => tagSet.has(tag))) continue;

    seenContactIds.add(contact.contactId);

    if (!isContactEligibleForChannel(contact, input.channel)) {
      suppressedCount += 1;
      continue;
    }

    const destinationKey =
      input.channel === "email_resend"
        ? contact.emailNormalized
        : (contact.phoneE164 ?? "");
    if (destinationKey.length === 0 || seenDestinations.has(destinationKey)) {
      continue;
    }

    seenDestinations.add(destinationKey);
    eligible.push(contact);
  }

  return {
    eligible,
    suppressedCount,
  };
}

/**
 * Firma un token HMAC-SHA256 para revocación ARCO/LFPDPPP (`POST /crm/unsubscribe`).
 */
export async function signCrmUnsubscribeToken(input: {
  readonly secret: string;
  readonly organizationId: string;
  readonly contactId: string;
  readonly issuedAtSec: number;
}): Promise<string> {
  if (!isValidUuid(input.organizationId) || !isValidUuid(input.contactId)) {
    throw new RangeError("organizationId y contactId deben ser UUID válidos.");
  }
  if (!Number.isSafeInteger(input.issuedAtSec) || input.issuedAtSec <= 0) {
    throw new RangeError("issuedAtSec debe ser un entero Unix positivo.");
  }
  const message = `crm-unsubscribe:${UNSUBSCRIBE_TOKEN_VERSION}:${input.organizationId}:${input.contactId}:${input.issuedAtSec}`;
  const sig = await hmacSha256Base64Url(input.secret, message);
  return `${UNSUBSCRIBE_TOKEN_VERSION}.${input.organizationId}.${input.contactId}.${input.issuedAtSec}.${sig}`;
}

/**
 * Verifica en tiempo constante un token HMAC-SHA256 de revocación ARCO/LFPDPPP.
 */
async function verifyCrmUnsubscribeToken(input: {
  readonly secret: string;
  readonly token: string;
  readonly nowMs: number;
}): Promise<
  | { readonly ok: true; readonly organizationId: string; readonly contactId: string }
  | { readonly ok: false; readonly reason: "malformed" | "expired" | "invalid_signature" }
> {
  const trimmed = input.token.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 5) {
    return { ok: false, reason: "malformed" };
  }
  const [version, organizationId, contactId, issuedAtRaw, providedSig] = parts;
  if (
    version !== UNSUBSCRIBE_TOKEN_VERSION ||
    !organizationId ||
    !contactId ||
    !issuedAtRaw ||
    !providedSig ||
    !isValidUuid(organizationId) ||
    !isValidUuid(contactId) ||
    !/^\d{10,12}$/.test(issuedAtRaw) ||
    !/^[A-Za-z0-9_-]{32,64}$/.test(providedSig)
  ) {
    return { ok: false, reason: "malformed" };
  }

  const issuedAtSec = Number.parseInt(issuedAtRaw, 10);
  const nowSec = Math.floor(input.nowMs / 1_000);
  if (
    !Number.isSafeInteger(issuedAtSec) ||
    issuedAtSec > nowSec + UNSUBSCRIBE_CLOCK_SKEW_SEC ||
    nowSec - issuedAtSec > UNSUBSCRIBE_TOKEN_MAX_AGE_SEC
  ) {
    return { ok: false, reason: "expired" };
  }

  const message = `crm-unsubscribe:${UNSUBSCRIBE_TOKEN_VERSION}:${organizationId}:${contactId}:${issuedAtSec}`;
  const expectedSig = await hmacSha256Base64Url(input.secret, message);
  const valid = await timingSafeEqualString(providedSig, expectedSig);
  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }

  return { ok: true, organizationId, contactId };
}

function buildSeedContacts(): readonly CrmContactRecord[] {
  return [
    {
      contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c101",
      organizationId: SEED_SOLARIS_ORG_ID,
      fullName: "Camila Mendoza",
      emailNormalized: "camila.mendoza@correo.example.com",
      phoneE164: "+525512340101",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      consentRecordedAtIso: "2026-12-01T18:10:00.000Z",
      tags: ["vip", "cdmx", "comprador-recurrente"],
      totalSpentCents: cents(485_000),
      ordersCount: 4,
      lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
      citySlug: "cdmx",
      createdAtIso: "2026-11-12T15:00:00.000Z",
      updatedAtIso: "2026-12-09T20:15:00.000Z",
    },
    {
      contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c102",
      organizationId: SEED_SOLARIS_ORG_ID,
      fullName: "Diego Morales",
      emailNormalized: "diego.morales@correo.example.com",
      phoneE164: "+524421980102",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: false,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      consentRecordedAtIso: "2026-12-03T21:40:00.000Z",
      tags: ["queretaro", "preventa"],
      totalSpentCents: cents(190_000),
      ordersCount: 2,
      lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
      citySlug: "queretaro",
      createdAtIso: "2026-11-20T18:00:00.000Z",
      updatedAtIso: "2026-12-03T21:40:00.000Z",
    },
    {
      contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c103",
      organizationId: SEED_SOLARIS_ORG_ID,
      fullName: "Valeria Ríos",
      emailNormalized: "valeria.rios@correo.example.com",
      phoneE164: "+525598760103",
      marketingEmailOptIn: false,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "waitlist_opt_in",
      consentRecordedAtIso: "2026-12-05T14:22:00.000Z",
      tags: ["vip", "cdmx"],
      totalSpentCents: cents(310_000),
      ordersCount: 3,
      lastEventTitle: "Noche Analógica · Foro Roma",
      citySlug: "cdmx",
      createdAtIso: "2026-11-25T10:30:00.000Z",
      updatedAtIso: "2026-12-05T14:22:00.000Z",
    },
    {
      contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c104",
      organizationId: SEED_SOLARIS_ORG_ID,
      fullName: "Mateo Castañeda",
      emailNormalized: "mateo.castaneda@correo.example.com",
      phoneE164: "+523314550104",
      marketingEmailOptIn: false,
      marketingWhatsappOptIn: false,
      optOutAtIso: "2026-12-06T09:15:00.000Z",
      consentSource: "arco_revoked",
      consentRecordedAtIso: "2026-12-06T09:15:00.000Z",
      tags: ["vip", "cdmx", "comprador-recurrente"],
      totalSpentCents: cents(640_000),
      ordersCount: 5,
      lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
      citySlug: "cdmx",
      createdAtIso: "2026-10-18T12:00:00.000Z",
      updatedAtIso: "2026-12-06T09:15:00.000Z",
    },
  ];
}

export function createCrmStore(options?: { readonly seedDemoData?: boolean | undefined }): CrmStore {
  const contactsByOrg = new Map<string, Map<string, CrmContactRecord>>();
  const emailIndexByOrg = new Map<string, Map<string, string>>();
  const creditsByOrg = new Map<string, { emailCredits: number; whatsappCredits: number }>();
  const campaignsByOrg = new Map<string, CrmCampaignRecord[]>();
  const auditLogs: CrmAuditLogRecord[] = [];

  const ensureOrgContactMap = (orgId: string) => {
    let map = contactsByOrg.get(orgId);
    if (!map) {
      map = new Map<string, CrmContactRecord>();
      contactsByOrg.set(orgId, map);
    }
    return map;
  };

  const ensureOrgEmailIndex = (orgId: string) => {
    let map = emailIndexByOrg.get(orgId);
    if (!map) {
      map = new Map<string, string>();
      emailIndexByOrg.set(orgId, map);
    }
    return map;
  };

  const ensureOrgCredits = (orgId: string) => {
    let credits = creditsByOrg.get(orgId);
    if (!credits) {
      credits = { emailCredits: 0, whatsappCredits: 0 };
      creditsByOrg.set(orgId, credits);
    }
    return credits;
  };

  const store: CrmStore = {
    upsertContact(contact) {
      const normalizedEmail = normalizeEmail(contact.emailNormalized);
      const uniqueTags = Array.from(
        new Set(contact.tags.map(normalizeTag).filter((t) => t.length > 0)),
      );
      const orgContacts = ensureOrgContactMap(contact.organizationId);
      const orgEmails = ensureOrgEmailIndex(contact.organizationId);

      // Clave única (organizationId, emailNormalized): si ya existe, preserva su contactId canónico
      const existingIdByEmail = orgEmails.get(normalizedEmail);
      const resolvedContactId =
        existingIdByEmail && existingIdByEmail !== contact.contactId
          ? existingIdByEmail
          : contact.contactId;

      const previous = orgContacts.get(resolvedContactId);
      if (previous && previous.emailNormalized !== normalizedEmail) {
        orgEmails.delete(previous.emailNormalized);
      }

      // Invariante LFPDPPP: si optOutAtIso !== null, forzar ambos canales a false
      const revoked = contact.optOutAtIso !== null;
      const sanitized: CrmContactRecord = {
        ...contact,
        contactId: resolvedContactId,
        emailNormalized: normalizedEmail,
        marketingEmailOptIn: revoked ? false : contact.marketingEmailOptIn,
        marketingWhatsappOptIn: revoked ? false : contact.marketingWhatsappOptIn,
        tags: uniqueTags,
      };

      orgContacts.set(resolvedContactId, sanitized);
      orgEmails.set(normalizedEmail, resolvedContactId);
      return sanitized;
    },

    listContactsByOrg(orgId) {
      const orgContacts = contactsByOrg.get(orgId);
      if (!orgContacts) return [];
      return Array.from(orgContacts.values());
    },

    getContactByIdForOrg(orgId, contactId) {
      const contact = contactsByOrg.get(orgId)?.get(contactId);
      if (!contact || contact.organizationId !== orgId) return null;
      return contact;
    },

    getContactByEmailForOrg(orgId, emailNormalized) {
      const normalized = normalizeEmail(emailNormalized);
      const contactId = emailIndexByOrg.get(orgId)?.get(normalized);
      if (!contactId) return null;
      return store.getContactByIdForOrg(orgId, contactId);
    },

    optOutContactForOrg({ orgId, contactId, optOutAtIso }) {
      const orgContacts = contactsByOrg.get(orgId);
      const existing = orgContacts?.get(contactId);
      if (!existing || existing.organizationId !== orgId || !orgContacts) return null;

      const alreadyOptedOut =
        existing.optOutAtIso !== null &&
        !existing.marketingEmailOptIn &&
        !existing.marketingWhatsappOptIn;

      const updated: CrmContactRecord = {
        ...existing,
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: false,
        optOutAtIso: existing.optOutAtIso ?? optOutAtIso,
        consentSource: "arco_revoked",
        updatedAtIso: optOutAtIso,
      };
      orgContacts.set(contactId, updated);
      return { contact: updated, alreadyOptedOut };
    },

    getCreditsForOrg(orgId) {
      const credits = ensureOrgCredits(orgId);
      return {
        emailCredits: credits.emailCredits,
        whatsappCredits: credits.whatsappCredits,
      };
    },

    setCreditsForOrg(orgId, nextCredits) {
      if (
        !Number.isSafeInteger(nextCredits.emailCredits) ||
        nextCredits.emailCredits < 0 ||
        !Number.isSafeInteger(nextCredits.whatsappCredits) ||
        nextCredits.whatsappCredits < 0
      ) {
        throw new RangeError("Los saldos de créditos CRM deben ser enteros no negativos.");
      }
      creditsByOrg.set(orgId, {
        emailCredits: nextCredits.emailCredits,
        whatsappCredits: nextCredits.whatsappCredits,
      });
      return store.getCreditsForOrg(orgId);
    },

    deductCreditsAtomic(orgId, channel, amount) {
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new RangeError("El monto de créditos a deducir debe ser un entero no negativo.");
      }
      const credits = ensureOrgCredits(orgId);
      if (channel === "email_resend") {
        if (credits.emailCredits < amount) {
          return { ok: false, available: credits.emailCredits };
        }
        credits.emailCredits -= amount;
        return { ok: true, remaining: credits.emailCredits };
      }
      if (credits.whatsappCredits < amount) {
        return { ok: false, available: credits.whatsappCredits };
      }
      credits.whatsappCredits -= amount;
      return { ok: true, remaining: credits.whatsappCredits };
    },

    refundCreditsAtomic(orgId, channel, amount) {
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new RangeError("El monto de créditos a reembolsar debe ser un entero no negativo.");
      }
      const credits = ensureOrgCredits(orgId);
      if (channel === "email_resend") {
        credits.emailCredits += amount;
        return credits.emailCredits;
      }
      credits.whatsappCredits += amount;
      return credits.whatsappCredits;
    },

    saveCampaign(campaign) {
      const list = campaignsByOrg.get(campaign.organizationId) ?? [];
      const existingIdx = list.findIndex((item) => item.campaignId === campaign.campaignId);
      if (existingIdx >= 0) {
        list[existingIdx] = campaign;
      } else {
        list.unshift(campaign);
      }
      campaignsByOrg.set(campaign.organizationId, list);
      return campaign;
    },

    listCampaignsByOrg(orgId) {
      return campaignsByOrg.get(orgId) ?? [];
    },

    appendAuditLog(entry) {
      auditLogs.unshift(entry);
      if (auditLogs.length > 10_000) {
        auditLogs.length = 10_000;
      }
      return entry;
    },

    listAuditLogsByOrg(orgId) {
      return auditLogs.filter((entry) => entry.organizationId === orgId);
    },
  };

  if (options?.seedDemoData !== false) {
    for (const contact of buildSeedContacts()) {
      store.upsertContact(contact);
    }
    store.setCreditsForOrg(SEED_SOLARIS_ORG_ID, {
      emailCredits: 1_200,
      whatsappCredits: 350,
    });
    store.saveCampaign({
      campaignId: "019b04a2-8c1e-7a21-b410-9f4a2026ca01",
      organizationId: SEED_SOLARIS_ORG_ID,
      channel: "email_resend",
      subject: "Preventa exclusiva VIP · Solaris Sessions Fase 2",
      segment: {
        tags: ["vip"],
        minOrders: 1,
        citySlug: null,
        contactIds: [],
      },
      eligibleCount: 1,
      sentCount: 1,
      failedCount: 0,
      suppressedCount: 2,
      creditsCharged: 1,
      status: "sent",
      createdByUserId: "019b04a2-8c1e-7a21-b410-9f4a20260001",
      createdAtIso: "2026-12-08T19:00:00.000Z",
      completedAtIso: "2026-12-08T19:00:01.000Z",
    });
  }

  return store;
}

function isSimulatedDeliveryAllowed(env: Env | undefined): boolean {
  const environment = (readOptionalEnvValue(env, "ENVIRONMENT") ?? "production").toLowerCase();
  return environment === "development" || environment === "test";
}

function createDefaultDeliveryAdapter(envResolver: () => Env | undefined): CrmDeliveryAdapter {
  return {
    async sendEmailResend(payload) {
      const env = envResolver();
      const apiKey = readOptionalEnvValue(env, "RESEND_API_KEY");
      const fromAddress =
        readOptionalEnvValue(env, "EMAIL_FROM_MARKETING") ?? "novedades@eventos.now";

      if (!apiKey) {
        if (!isSimulatedDeliveryAllowed(env)) {
          return { ok: false, errorCode: "RESEND_NOT_CONFIGURED" };
        }
        return {
          ok: true,
          providerMessageId: `resend_sim_${payload.campaignId.slice(-8)}_${payload.contactId.slice(-6)}`,
        };
      }

      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `${payload.campaignId}:${payload.contactId}`,
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [payload.toEmail],
          subject: payload.subject,
          text: payload.textBody,
          headers: payload.headers,
        }),
        signal: payload.signal,
      });

      if (!response.ok) {
        return { ok: false, errorCode: `RESEND_HTTP_${response.status}` };
      }

      const data = (await response.json().catch(() => null)) as { id?: unknown } | null;
      return {
        ok: true,
        providerMessageId:
          typeof data?.id === "string" ? data.id : `resend_${payload.campaignId.slice(-8)}`,
      };
    },

    async sendWhatsappMarketing(payload) {
      const env = envResolver();
      const accessToken = readOptionalEnvValue(env, "WHATSAPP_CLOUD_ACCESS_TOKEN");
      const phoneNumberId = readOptionalEnvValue(env, "WHATSAPP_PHONE_NUMBER_ID");

      if (!accessToken || !phoneNumberId) {
        if (!isSimulatedDeliveryAllowed(env)) {
          return { ok: false, errorCode: "WHATSAPP_NOT_CONFIGURED" };
        }
        return {
          ok: true,
          providerMessageId: `wa_sim_${payload.campaignId.slice(-8)}_${payload.contactId.slice(-6)}`,
        };
      }

      const response = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: payload.toPhoneE164.replace(/^\+/, ""),
            type: "text",
            text: {
              preview_url: false,
              body: payload.textBody,
            },
          }),
          signal: payload.signal,
        },
      );

      if (!response.ok) {
        return { ok: false, errorCode: `WHATSAPP_HTTP_${response.status}` };
      }

      const data = (await response.json().catch(() => null)) as {
        messages?: ReadonlyArray<{ id?: unknown }>;
      } | null;
      const firstId = data?.messages?.[0]?.id;
      return {
        ok: true,
        providerMessageId:
          typeof firstId === "string" ? firstId : `wa_${payload.campaignId.slice(-8)}`,
      };
    },
  };
}

function parsePositiveIntParam(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function recordCrmAudit(input: {
  readonly c: Context<AuthAppEnv>;
  readonly store: CrmStore;
  readonly authService: AuthService;
  readonly orgId: string;
  readonly actorUserId: string | null;
  readonly action: CrmAuditAction;
  readonly entityType: "crm_contact" | "crm_campaign";
  readonly entityId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly nowMs: number;
}): CrmAuditLogRecord {
  const occurredAtIso = new Date(input.nowMs).toISOString();
  const entry: CrmAuditLogRecord = {
    id: generateUuidV7(input.nowMs),
    organizationId: input.orgId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadata: input.metadata,
    occurredAtIso,
  };

  input.store.appendAuditLog(entry);
  input.authService.store.appendAuditLog({
    id: entry.id,
    organizationId: entry.organizationId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    diffJson: entry.metadata,
    ipAddress: extractClientIp(
      input.c.req.raw,
      input.authService.resolveConfig(input.c.env).environment,
    ),
    createdAt: occurredAtIso,
  });

  emitSafeAuditLog({
    event: entry.action,
    outcome: "allow",
    requestId: input.c.get("requestId"),
    ...(entry.actorUserId ? { userId: entry.actorUserId } : {}),
    organizationId: entry.organizationId,
    timestamp: occurredAtIso,
  });

  return entry;
}

const MAX_UNSUBSCRIBE_BODY_BYTES = 4_096;
const ephemeralUnsubscribeSecretByStore = new WeakMap<CrmStore, string>();

function resolveSharedUnsubscribeSecret(
  store: CrmStore,
  overrideSecret: string | undefined,
  env: Env | undefined,
): string | null {
  const override = overrideSecret?.trim();
  if (override !== undefined && override.length > 0) {
    return TEXT_ENCODER.encode(override).byteLength >= MIN_SIGNING_SECRET_BYTES ? override : null;
  }
  const crmSecret = readOptionalEnvValue(env, "CRM_UNSUBSCRIBE_SECRET");
  if (crmSecret !== undefined) {
    return TEXT_ENCODER.encode(crmSecret).byteLength >= MIN_SIGNING_SECRET_BYTES
      ? crmSecret
      : null;
  }
  const authSecret = readOptionalEnvValue(env, "BETTER_AUTH_SECRET");
  if (authSecret !== undefined) {
    return TEXT_ENCODER.encode(authSecret).byteLength >= MIN_SIGNING_SECRET_BYTES
      ? authSecret
      : null;
  }
  const environment = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
  if (environment !== "development" && environment !== "test") {
    return null;
  }
  let secret = ephemeralUnsubscribeSecretByStore.get(store);
  if (!secret) {
    secret = randomBase64Url(32);
    ephemeralUnsubscribeSecretByStore.set(store, secret);
  }
  return secret;
}

/**
 * Handler público reutilizable de baja ARCO/LFPDPPP (`POST /api/v1/studio/crm/unsubscribe`
 * y alias `POST /api/v1/crm/unsubscribe`) preservando `requestId` y con límite estricto de payload.
 */
export function createPublicCrmUnsubscribeHandler(options: CrmRoutesOptions) {
  const { authService } = options;
  const store = options.store ?? createCrmStore({ seedDemoData: true });
  const nowFn = options.now ?? (() => authService.nowMs());

  return async (c: Context<AuthAppEnv>) => {
    c.header("Cache-Control", "private, no-store");
    const signingSecret = resolveSharedUnsubscribeSecret(
      store,
      options.unsubscribeSecretOverride,
      c.env,
    );
    if (!signingSecret) {
      return authErrorResponse(
        c,
        503,
        "CRM_SIGNING_NOT_CONFIGURED",
        "Servicio de baja firmada no configurado en este entorno.",
        false,
      );
    }

    const rawContentLength = c.req.header("Content-Length");
    if (rawContentLength !== undefined) {
      const parsedLength = Number(rawContentLength);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_UNSUBSCRIBE_BODY_BYTES) {
        return authErrorResponse(
          c,
          413,
          "PAYLOAD_TOO_LARGE",
          "El cuerpo de la solicitud excede el límite permitido.",
          false,
        );
      }
    }

    let token = c.req.query("token")?.trim() ?? "";
    const contentType = c.req.header("Content-Type")?.toLowerCase() ?? "";

    if (!token && contentType.includes("application/json")) {
      const rawText = await c.req.text();
      if (TEXT_ENCODER.encode(rawText).byteLength > MAX_UNSUBSCRIBE_BODY_BYTES) {
        return authErrorResponse(
          c,
          413,
          "PAYLOAD_TOO_LARGE",
          "El cuerpo de la solicitud excede el límite permitido.",
          false,
        );
      }
      let rawBody: unknown;
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }
      const parsed = parseStrictJsonObject(rawBody, UNSUBSCRIBE_BODY_KEYS);
      if (!parsed || typeof parsed.token !== "string") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Token de cancelación ARCO requerido.",
          false,
        );
      }
      token = parsed.token.trim();
    }

    if (!token) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Token de cancelación ARCO requerido.",
        false,
      );
    }

    const nowMs = nowFn();
    const verified = await verifyCrmUnsubscribeToken({
      secret: signingSecret,
      token,
      nowMs,
    });

    if (!verified.ok) {
      emitSafeAuditLog({
        event: "crm.unsubscribe_token_rejected",
        outcome: "deny",
        code: "INVALID_UNSUBSCRIBE_TOKEN",
        requestId: c.get("requestId"),
        timestamp: new Date(nowMs).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "INVALID_UNSUBSCRIBE_TOKEN",
        "El enlace de cancelación de suscripción es inválido o ha expirado.",
        false,
      );
    }

    const optOutAtIso = new Date(nowMs).toISOString();
    const result = store.optOutContactForOrg({
      orgId: verified.organizationId,
      contactId: verified.contactId,
      optOutAtIso,
    });

    if (!result) {
      return authErrorResponse(
        c,
        404,
        "CRM_CONTACT_NOT_FOUND",
        "No se encontró la suscripción asociada al enlace.",
        false,
      );
    }

    const emailHash = (await sha256Base64Url(result.contact.emailNormalized)).slice(0, 16);
    const audit = recordCrmAudit({
      c,
      store,
      authService,
      orgId: verified.organizationId,
      actorUserId: null,
      action: "crm.unsubscribe_public_arco",
      entityType: "crm_contact",
      entityId: result.contact.contactId,
      metadata: {
        channelScope: "all_marketing",
        contactEmailHashPrefix: emailHash,
        verifiedByHmac: true,
        alreadyOptedOut: result.alreadyOptedOut,
        lfpdppp: true,
      },
      nowMs,
    });

    const responseBody: CrmOptOutResponseDto = {
      organizationId: verified.organizationId,
      contactId: result.contact.contactId,
      marketingEmailOptIn: false,
      marketingWhatsappOptIn: false,
      optOutAtIso: result.contact.optOutAtIso ?? optOutAtIso,
      alreadyOptedOut: result.alreadyOptedOut,
      auditLogId: audit.id,
    };

    return c.json(responseBody, 200);
  };
}

/**
 * Crea las rutas CRM multi-tenant LFPDPPP montables bajo `/api/v1/studio`.
 */
export function createCrmRoutes(options: CrmRoutesOptions): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const { authService } = options;
  const store = options.store ?? createCrmStore({ seedDemoData: true });
  const nowFn = options.now ?? (() => authService.nowMs());
  const publicApiOrigin = (options.publicApiOrigin ?? "https://api.eventos.now").replace(/\/+$/, "");

  const resolveUnsubscribeSecret = (env: Env | undefined): string | null =>
    resolveSharedUnsubscribeSecret(store, options.unsubscribeSecretOverride, env);

  const completedCampaigns = new Map<string, CompletedIdempotencyEntry<CrmCampaignCreateResponseDto>>();
  const inFlightCampaigns = new Map<string, InFlightIdempotencyEntry<CrmCampaignCreateResponseDto>>();

  const setBoundedEntry = <T>(map: Map<string, T>, max: number, key: string, value: T): void => {
    while (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, value);
  };

  router.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  /**
   * 1. GET /orgs/:orgId/crm/audiences — Lista paginada/filtrable de contactos con resumen LFPDPPP y créditos.
   */
  router.get(
    "/orgs/:orgId/crm/audiences",
    requireOrgPermission(authService, { permission: "orders:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const rawTag = c.req.query("tag")?.trim().toLowerCase();
      const rawChannel = c.req.query("channel")?.trim().toLowerCase();
      const rawOptInOnly = c.req.query("optInOnly")?.trim().toLowerCase();
      const rawQuery = c.req.query("q")?.trim().toLowerCase();
      const page = parsePositiveIntParam(c.req.query("page"), 1, 1, 10_000);
      const pageSize = parsePositiveIntParam(
        c.req.query("pageSize"),
        DEFAULT_PAGE_SIZE,
        1,
        MAX_PAGE_SIZE,
      );

      if (page === null || pageSize === null) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Parámetros de paginación inválidos (page >= 1, pageSize entre 1 y 100).",
          false,
        );
      }

      if (
        rawChannel !== undefined &&
        rawChannel !== "" &&
        rawChannel !== "email" &&
        rawChannel !== "whatsapp" &&
        rawChannel !== "all"
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Parámetro channel inválido. Usa 'email', 'whatsapp' o 'all'.",
          false,
        );
      }

      if (
        rawOptInOnly !== undefined &&
        rawOptInOnly !== "" &&
        rawOptInOnly !== "true" &&
        rawOptInOnly !== "false"
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Parámetro optInOnly inválido. Usa 'true' o 'false'.",
          false,
        );
      }

      if (rawTag && !TAG_SLUG_RE.test(rawTag)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Parámetro tag inválido (solo minúsculas, dígitos, '-' o '_').",
          false,
        );
      }

      const allOrgContacts = store.listContactsByOrg(orgId);
      const credits = store.getCreditsForOrg(orgId);
      const summary = buildAudienceSummary(allOrgContacts, credits);

      const optInOnly = rawOptInOnly === "true";
      const filtered = allOrgContacts.filter((contact) => {
        if (contact.organizationId !== orgId) return false;
        if (rawTag && !contact.tags.includes(rawTag)) return false;

        if (rawChannel === "email") {
          if (optInOnly) {
            if (!isContactEligibleForChannel(contact, "email_resend")) return false;
          } else if (!isValidEmail(contact.emailNormalized)) {
            return false;
          }
        } else if (rawChannel === "whatsapp") {
          if (optInOnly) {
            if (!isContactEligibleForChannel(contact, "whatsapp_marketing")) return false;
          } else if (contact.phoneE164 === null || !E164_PHONE_RE.test(contact.phoneE164)) {
            return false;
          }
        } else if (optInOnly) {
          if (
            !isContactEligibleForChannel(contact, "email_resend") &&
            !isContactEligibleForChannel(contact, "whatsapp_marketing")
          ) {
            return false;
          }
        }

        if (rawQuery && rawQuery.length > 0) {
          const haystack = [
            contact.fullName.toLowerCase(),
            contact.citySlug?.toLowerCase() ?? "",
            contact.lastEventTitle?.toLowerCase() ?? "",
            ...contact.tags,
          ].join(" ");
          if (!haystack.includes(rawQuery)) return false;
        }

        return true;
      });

      const totalItems = filtered.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const startIndex = (page - 1) * pageSize;
      const pageItems = filtered.slice(startIndex, startIndex + pageSize).map(toContactDto);

      const responseBody: CrmAudienceListResponseDto = {
        organizationId: orgId,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages,
        },
        contacts: pageItems,
      };

      return c.json(responseBody, 200);
    },
  );

  /**
   * 2. POST /orgs/:orgId/crm/contacts/opt-out — Revocación ARCO/LFPDPPP inmediata desde Promoter Studio.
   */
  router.post(
    "/orgs/:orgId/crm/contacts/opt-out",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const actor = c.get("authUser");
      if (!actor) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, OPT_OUT_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos inválidos en la solicitud de opt-out ARCO.",
          false,
        );
      }

      const rawContactId = typeof body.contactId === "string" ? body.contactId.trim() : undefined;
      const rawEmail = typeof body.email === "string" ? body.email.trim() : undefined;
      const rawReason = typeof body.reason === "string" ? body.reason.trim() : "arco_studio_opt_out";

      if (!rawContactId && !rawEmail) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Debes proporcionar contactId o email para ejecutar la revocación ARCO.",
          false,
        );
      }
      if (rawContactId && !isValidUuid(rawContactId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "contactId inválido.", false);
      }
      if (rawEmail && !isValidEmail(rawEmail)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Formato de correo inválido.", false);
      }
      if (rawReason.length === 0 || rawReason.length > 160 || HEADER_CONTROL_CHAR_RE.test(rawReason)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Motivo ARCO inválido.", false);
      }

      const targetContact = rawContactId
        ? store.getContactByIdForOrg(orgId, rawContactId)
        : rawEmail
          ? store.getContactByEmailForOrg(orgId, normalizeEmail(rawEmail))
          : null;

      if (!targetContact) {
        return authErrorResponse(
          c,
          404,
          "CRM_CONTACT_NOT_FOUND",
          "Contacto no encontrado en la audiencia de esta organización.",
          false,
        );
      }

      const nowMs = nowFn();
      const optOutAtIso = new Date(nowMs).toISOString();
      const result = store.optOutContactForOrg({
        orgId,
        contactId: targetContact.contactId,
        optOutAtIso,
      });

      if (!result) {
        return authErrorResponse(
          c,
          404,
          "CRM_CONTACT_NOT_FOUND",
          "Contacto no encontrado en la audiencia de esta organización.",
          false,
        );
      }

      const emailHash = (await sha256Base64Url(result.contact.emailNormalized)).slice(0, 16);
      const audit = recordCrmAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: actor.id,
        action: "crm.contact_opt_out",
        entityType: "crm_contact",
        entityId: result.contact.contactId,
        metadata: {
          channelScope: "all_marketing",
          contactEmailHashPrefix: emailHash,
          reasonCode: rawReason.slice(0, 64),
          alreadyOptedOut: result.alreadyOptedOut,
          lfpdppp: true,
        },
        nowMs,
      });

      const responseBody: CrmOptOutResponseDto = {
        organizationId: orgId,
        contactId: result.contact.contactId,
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: false,
        optOutAtIso: result.contact.optOutAtIso ?? optOutAtIso,
        alreadyOptedOut: result.alreadyOptedOut,
        auditLogId: audit.id,
      };

      return c.json(responseBody, 200);
    },
  );

  /**
   * 3. POST /crm/unsubscribe — Revocación pública ARCO/LFPDPPP firmada HMAC (sin sesión Studio).
   * Soporta `{ token }` en JSON y RFC 8058 One-Click (`?token=...` con cuerpo `List-Unsubscribe=One-Click`).
   */
  router.post(
    "/crm/unsubscribe",
    createPublicCrmUnsubscribeHandler({ ...options, store }),
  );

  /**
   * 4. GET /orgs/:orgId/crm/campaigns — Lista campañas de la organización y métricas de envío/supresión.
   */
  router.get(
    "/orgs/:orgId/crm/campaigns",
    requireOrgPermission(authService, { permission: "orders:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const campaigns = store.listCampaignsByOrg(orgId);
      const credits = store.getCreditsForOrg(orgId);
      return c.json(
        {
          organizationId: orgId,
          credits: {
            emailCreditsBalance: credits.emailCredits,
            whatsappCreditsBalance: credits.whatsappCredits,
          },
          campaigns,
        },
        200,
      );
    },
  );

  /**
   * 5. POST /orgs/:orgId/crm/campaigns — Despacho idempotente con supresión LFPDPPP y créditos enteros atómicos.
   */
  router.post(
    "/orgs/:orgId/crm/campaigns",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const actor = c.get("authUser");
      if (!actor) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }

      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
      if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Cabecera Idempotency-Key requerida (8 a 128 caracteres alfanuméricos, _, ., :, -).",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, CREATE_CAMPAIGN_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos no permitidos en el payload de campaña CRM.",
          false,
        );
      }

      const channel = body.channel;
      if (
        typeof channel !== "string" ||
        !ALLOWED_CAMPAIGN_CHANNELS.has(channel as CrmCampaignChannel)
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "channel inválido. Usa 'email_resend' o 'whatsapp_marketing'.",
          false,
        );
      }
      const typedChannel = channel as CrmCampaignChannel;

      const subject = typeof body.subject === "string" ? body.subject.trim() : "";
      if (subject.length < 3 || subject.length > 160 || HEADER_CONTROL_CHAR_RE.test(subject)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "subject inválido (3 a 160 caracteres sin saltos de línea ni caracteres de control).",
          false,
        );
      }

      const messageBody = typeof body.body === "string" ? body.body.trim() : "";
      if (messageBody.length < 10 || messageBody.length > 4_000 || messageBody.includes("\0")) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "body inválido (10 a 4,000 caracteres).",
          false,
        );
      }

      let normalizedTags: string[] = [];
      if (body.tags !== undefined) {
        if (!Array.isArray(body.tags) || body.tags.length > MAX_TAGS_FILTER) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `tags debe ser una lista de máximo ${MAX_TAGS_FILTER} etiquetas.`,
            false,
          );
        }
        const tagSet = new Set<string>();
        for (const item of body.tags) {
          if (typeof item !== "string") {
            return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cada tag debe ser texto.", false);
          }
          const cleanTag = normalizeTag(item);
          if (!TAG_SLUG_RE.test(cleanTag)) {
            return authErrorResponse(
              c,
              400,
              "VALIDATION_ERROR",
              `Etiqueta inválida '${cleanTag}' (usa solo minúsculas, dígitos, '-' o '_').`,
              false,
            );
          }
          tagSet.add(cleanTag);
        }
        normalizedTags = Array.from(tagSet).sort();
      }

      let minOrders = 0;
      if (body.minOrders !== undefined) {
        if (
          typeof body.minOrders !== "number" ||
          !Number.isSafeInteger(body.minOrders) ||
          body.minOrders < 0 ||
          body.minOrders > 10_000
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "minOrders debe ser un entero entre 0 y 10000.",
            false,
          );
        }
        minOrders = body.minOrders;
      }

      let citySlug: string | null = null;
      if (body.citySlug !== undefined && body.citySlug !== null) {
        if (typeof body.citySlug !== "string") {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "citySlug inválido.", false);
        }
        const trimmedCity = normalizeTag(body.citySlug);
        if (trimmedCity.length > 0) {
          if (!TAG_SLUG_RE.test(trimmedCity)) {
            return authErrorResponse(c, 400, "VALIDATION_ERROR", "citySlug inválido.", false);
          }
          citySlug = trimmedCity;
        }
      }

      let contactIds: string[] = [];
      if (body.contactIds !== undefined) {
        if (!Array.isArray(body.contactIds) || body.contactIds.length > MAX_CONTACT_IDS_FILTER) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `contactIds debe ser una lista de máximo ${MAX_CONTACT_IDS_FILTER} UUIDs.`,
            false,
          );
        }
        const idSet = new Set<string>();
        for (const item of body.contactIds) {
          if (typeof item !== "string" || !isValidUuid(item.trim())) {
            return authErrorResponse(
              c,
              400,
              "VALIDATION_ERROR",
              "Cada elemento en contactIds debe ser un UUID válido.",
              false,
            );
          }
          idSet.add(item.trim());
        }
        contactIds = Array.from(idSet).sort();
      }

      const signingSecret = resolveUnsubscribeSecret(c.env);
      if (!signingSecret) {
        return authErrorResponse(
          c,
          503,
          "CRM_SIGNING_NOT_CONFIGURED",
          "Secreto HMAC para enlaces List-Unsubscribe / ARCO no configurado.",
          false,
        );
      }

      const segment: CrmCampaignSegment = {
        tags: normalizedTags,
        minOrders,
        citySlug,
        contactIds,
      };

      // Huella determinista síncrona: cero microtask gap entre validación, idempotencia y deducción atómica
      const scopedKey = `${orgId}:${idempotencyKey}`;
      const fingerprint = JSON.stringify([
        orgId,
        typedChannel,
        subject,
        messageBody,
        normalizedTags,
        minOrders,
        citySlug,
        contactIds,
      ]);

      const completed = completedCampaigns.get(scopedKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_CONFLICT",
            "La Idempotency-Key ya fue usada con parámetros de campaña distintos.",
            false,
          );
        }
        return c.json({ ...completed.response, idempotentReplay: true }, 200);
      }

      const inFlight = inFlightCampaigns.get(scopedKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_CONFLICT",
            "Existe una campaña en curso con esta Idempotency-Key y parámetros distintos.",
            false,
          );
        }
        const awaited = await inFlight.promise;
        return c.json({ ...awaited, idempotentReplay: true }, 200);
      }

      // === SECCIÓN CRÍTICA SÍNCRONA (ZERO await): audiencia LFPDPPP + validación/deducción atómica de créditos ===
      const orgContacts = store.listContactsByOrg(orgId);
      const evaluation = evaluateCampaignRecipients({
        orgId,
        contacts: orgContacts,
        channel: typedChannel,
        segment,
      });

      const eligibleCount = evaluation.eligible.length;
      const suppressedCount = evaluation.suppressedCount;
      const deduction = store.deductCreditsAtomic(orgId, typedChannel, eligibleCount);
      if (!deduction.ok) {
        return authErrorResponse(
          c,
          402,
          "INSUFFICIENT_CRM_CREDITS",
          `Créditos insuficientes para despachar la campaña (${deduction.available} disponibles, ${eligibleCount} requeridos).`,
          false,
          {
            channel: typedChannel,
            credits_available: deduction.available,
            credits_required: eligibleCount,
            suppressed_count: suppressedCount,
          },
        );
      }

      const startedMs = nowFn();
      const createdAtIso = new Date(startedMs).toISOString();
      const campaignId = generateUuidV7(startedMs);
      const adapter = options.deliveryAdapter ?? createDefaultDeliveryAdapter(() => c.env);

      const executionPromise = (async (): Promise<CrmCampaignCreateResponseDto> => {
        let sentCount = 0;
        let failedCount = 0;
        let runtimeSuppressedCount = 0;
        const issuedAtSec = Math.floor(startedMs / 1_000);

        try {
          for (const recipient of evaluation.eligible) {
            // Doble defensa LFPDPPP en tiempo real: re-verifica contra el store antes de cada envío saliente
            // (bloquea incluso si llegó una baja ARCO concurrente durante el despacho de la campaña)
            const freshContact = store.getContactByIdForOrg(orgId, recipient.contactId);
            if (
              !freshContact ||
              freshContact.organizationId !== orgId ||
              !isContactEligibleForChannel(freshContact, typedChannel)
            ) {
              runtimeSuppressedCount += 1;
              continue;
            }

            const token = await signCrmUnsubscribeToken({
              secret: signingSecret,
              organizationId: orgId,
              contactId: freshContact.contactId,
              issuedAtSec,
            });
            const unsubscribeUrl = `${publicApiOrigin}/api/v1/studio/crm/unsubscribe?token=${encodeURIComponent(token)}`;
            const arcoFooter = `Aviso de Privacidad LFPDPPP · Derechos ARCO: cancela tu suscripción en un clic en ${unsubscribeUrl}`;

            let dispatchResult: CrmDispatchResult;
            try {
              if (typedChannel === "email_resend") {
                dispatchResult = await adapter.sendEmailResend({
                  campaignId,
                  organizationId: orgId,
                  contactId: freshContact.contactId,
                  toEmail: freshContact.emailNormalized,
                  subject,
                  textBody: `${messageBody}\n\n---\n${arcoFooter}`,
                  headers: {
                    "List-Unsubscribe": `<${unsubscribeUrl}>`,
                    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                  },
                  unsubscribeUrl,
                  signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
                });
              } else {
                const whatsappFooter = `Responde BAJA o ejerce tus derechos ARCO (LFPDPPP) en ${unsubscribeUrl}`;
                dispatchResult = await adapter.sendWhatsappMarketing({
                  campaignId,
                  organizationId: orgId,
                  contactId: freshContact.contactId,
                  toPhoneE164: freshContact.phoneE164!,
                  templateName: "eventos_now_promo_v1",
                  textBody: `${subject}\n\n${messageBody}\n\n${whatsappFooter}`,
                  arcoOptOutFooter: whatsappFooter,
                  unsubscribeUrl,
                  signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
                });
              }
            } catch {
              dispatchResult = { ok: false, errorCode: "PROVIDER_DISPATCH_ERROR" };
            }

            if (dispatchResult.ok) {
              sentCount += 1;
            } else {
              failedCount += 1;
            }
          }
        } catch (err) {
          const unusedCredits = Math.max(0, eligibleCount - sentCount);
          if (unusedCredits > 0) {
            store.refundCreditsAtomic(orgId, typedChannel, unusedCredits);
          }
          throw err;
        }

        const totalSuppressedCount = suppressedCount + runtimeSuppressedCount;
        const refundedCredits = failedCount + runtimeSuppressedCount;
        const remainingAfterRefund =
          refundedCredits > 0
            ? store.refundCreditsAtomic(orgId, typedChannel, refundedCredits)
            : deduction.remaining;
        const creditsCharged = sentCount;
        const completedMs = nowFn();
        const completedAtIso = new Date(completedMs).toISOString();

        const effectiveEligible = Math.max(0, eligibleCount - runtimeSuppressedCount);
        const status: CrmCampaignStatus =
          effectiveEligible === 0
            ? "suppressed"
            : failedCount === 0
              ? "sent"
              : sentCount > 0
                ? "partial_failure"
                : "failed";

        const campaignRecord: CrmCampaignRecord = {
          campaignId,
          organizationId: orgId,
          channel: typedChannel,
          subject,
          segment,
          eligibleCount: effectiveEligible,
          sentCount,
          failedCount,
          suppressedCount: totalSuppressedCount,
          creditsCharged,
          status,
          createdByUserId: actor.id,
          createdAtIso,
          completedAtIso,
        };
        store.saveCampaign(campaignRecord);

        const audit = recordCrmAudit({
          c,
          store,
          authService,
          orgId,
          actorUserId: actor.id,
          action: "crm.campaign_dispatched",
          entityType: "crm_campaign",
          entityId: campaignId,
          metadata: {
            channel: typedChannel,
            eligibleCount: effectiveEligible,
            sentCount,
            failedCount,
            suppressedCount: totalSuppressedCount,
            creditsCharged,
            creditsRemaining: remainingAfterRefund,
            status,
            tagsCount: segment.tags.length,
            minOrders: segment.minOrders,
          },
          nowMs: completedMs,
        });

        const response: CrmCampaignCreateResponseDto = {
          ...campaignRecord,
          creditsRemaining: remainingAfterRefund,
          auditLogId: audit.id,
          idempotentReplay: false,
        };

        setBoundedEntry(completedCampaigns, MAX_COMPLETED_CAMPAIGNS, scopedKey, {
          fingerprint,
          response,
        });

        return response;
      })();

      inFlightCampaigns.set(scopedKey, { fingerprint, promise: executionPromise });
      try {
        const result = await executionPromise;
        return c.json(result, 201);
      } finally {
        inFlightCampaigns.delete(scopedKey);
      }
    },
  );

  return router;
}
