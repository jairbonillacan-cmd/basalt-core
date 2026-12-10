/**
 * F2-005 (🔴 Tier Rojo) — Waitlist FIFO con claim links 30m, Transferencia 1-a-1 con rotación Ed25519
 * y Reventa Oficial con Face-Value Cap (`apps/api-core`, montada bajo `/api/v1`).
 *
 * Cumple RF-07, ADR-005, ADR-006, ADR-007, ADR-010 y api-contracts.md §2.3–§2.4:
 * - Waitlist FIFO:
 *   - `POST /api/v1/events/:eventId/waitlist`: alta idempotente por `(eventId, releaseId, emailNormalized)`,
 *     orden determinista `(joinedAtMs, sequence)`, `qty` 1..6, sin filtrar lista de otros usuarios.
 *   - `POST /api/v1/events/:eventId/waitlist/claim`: canje single-use síncrono atómico con hash SHA-256
 *     y `timingSafeEqualString` (`30m = 1_800_000ms` TTL, vinculado a `eventId`/`entryId`).
 *   - `POST /api/v1/studio/orgs/:orgId/events/:eventId/waitlist/notify-next`: protegido con
 *     `requireOrgPermission(authService, { permission: "events:write" })` + aislamiento cross-org `403`,
 *     selecciona estrictamente los siguientes `N` en FIFO, persiste solo el hash SHA-256 del token y
 *     despacha vía `onWaitlistBatchReady` / `WAITLIST_QUEUE`.
 * - Transferencia 1-a-1 con Rotación Ed25519:
 *   - `POST /api/v1/tickets/:ticketId/transfer`: dueño autenticado (`403 TICKET_NOT_OWNED`), estado `"valid"`,
 *     anti auto-transferencia (`400`), token CSPRNG hasheado (`24h` TTL) y bloqueo en `"transfer_pending"`.
 *   - `POST /api/v1/tickets/transfers/:transferId/accept`: destinatario autenticado con email verificado
 *     (`403 TRANSFER_RECIPIENT_MISMATCH`) + `timingSafeEqualString`, rota `qrNonce` y firma Ed25519 real
 *     (`signTicketQr`), revoca al instante el `qrNonce` previo y dispara `onTicketNonceRevoked`.
 *   - `DELETE /api/v1/tickets/:ticketId/transfer`: remitente cancela transferencia pendiente (`"valid"`).
 * - Reventa Oficial Face-Value Cap (`Cents` BIGINT, cero `float`):
 *   - `POST /api/v1/tickets/:ticketId/resale`: dueño autenticado (`403`), estado `"valid"`,
 *     invariante inviolable `0 < askingPriceCents <= maxAllowedCents <= faceValueCents`
 *     (`422 RESALE_FACE_VALUE_CAP_EXCEEDED` fail-closed).
 *   - `GET /api/v1/events/:eventId/resale`: catálogo público activo sin PII del vendedor.
 *   - `POST /api/v1/resale/:listingId/purchase`: comprador autenticado `!== vendedor` (`400 SELF_PURCHASE_FORBIDDEN`),
 *     `Idempotency-Key`, sección crítica síncrona anti-race `Promise.all` (1 `200`, resto `409`),
 *     rotación Ed25519 + revocación inmediata del `qrNonce` previo + `onTicketNonceRevoked`.
 *   - `DELETE /api/v1/resale/:listingId`: vendedor retira su listado activo (`403` anti-IDOR).
 */

import {
  MAX_BPS,
  basisPoints,
  cents,
  decodeBase64UrlStrict,
  encodeBase64Url,
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  isValidUuid,
  roundBps,
  signTicketQr,
  toSafeNumber,
  type BasisPoints,
  type Cents,
  type EventSigningKeyPair,
  type LineItemKind,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import {
  authErrorResponse,
  normalizeEmail,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
} from "../../auth/types";
import { requireAuth, requireOrgPermission } from "../../middleware/rbac";
import {
  InMemoryTurnstileReplayStore,
  verifyTurnstileAssertion,
  type TurnstileFetchLike,
  type TurnstileReplayStore,
} from "../../middleware/turnstile";

export const WAITLIST_CLAIM_TTL_MS = 30 * 60 * 1_000; // 30m = 1_800_000ms
export const TRANSFER_INVITE_TTL_MS = 24 * 60 * 60 * 1_000; // 24h
export const RESALE_RESERVATION_TTL_MS = 10 * 60 * 1_000; // 10m reserva pendiente de pago webhook
const WAITLIST_CLAIM_HOLD_MS = 10 * 60 * 1_000; // 10m hold tras canje
const WAITLIST_MIN_TTL_SECONDS = 60;
const WAITLIST_MAX_TTL_SECONDS = 1_800;
const WAITLIST_MIN_QTY = 1;
const WAITLIST_MAX_QTY = 6;
const WAITLIST_NOTIFY_MAX_BATCH = 100;
const MAX_REQUEST_BODY_BYTES = 16_384;
const MAX_WAITLIST_ENTRIES = 50_000;
const MAX_TRANSFERS = 50_000;
const MAX_RESALE_LISTINGS = 50_000;
const MAX_AUDIT_LOGS = 10_000;
const MAX_COMPLETED_PURCHASES = 10_000;
const MAX_DEV_SIGNING_KEYS = 128;

// Digests fijos para mantener trabajo constante anti-enumeración cuando un registro no existe
const DUMMY_SHA256_B64URL = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const DUMMY_UUID = "00000000-0000-7000-8000-000000000000";

const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const TOKEN_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;
const RESALE_PAYMENT_METHODS = new Set<string>([
  "card",
  "apple_pay",
  "google_pay",
  "spei",
  "mp_wallet",
]);

const WAITLIST_JOIN_BODY_KEYS = new Set<string>([
  "email",
  "qty",
  "releaseId",
  "phoneE164",
  "fullName",
]);
const WAITLIST_CLAIM_BODY_KEYS = new Set<string>(["claimToken", "entryId"]);
const WAITLIST_NOTIFY_BODY_KEYS = new Set<string>(["count", "releaseId", "ttlSeconds"]);
const TRANSFER_CREATE_BODY_KEYS = new Set<string>([
  "recipientEmail",
  "recipientName",
  "recipientPhoneE164",
]);
const TRANSFER_ACCEPT_BODY_KEYS = new Set<string>(["acceptToken", "holderName"]);
const RESALE_CREATE_BODY_KEYS = new Set<string>(["askingPriceCents"]);
const RESALE_PURCHASE_BODY_KEYS = new Set<string>([
  "buyerName",
  "expectedAskingPriceCents",
  "paymentMethod",
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeCleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || hasControlChars(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizeAndValidateEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = normalizeEmail(raw);
  if (
    normalized.length < 5 ||
    normalized.length > 254 ||
    hasControlChars(normalized) ||
    !STRICT_EMAIL_RE.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function parsePrefixedToken(
  rawToken: string,
  expectedPrefix: "wlc1" | "trf1",
): { readonly entityId: string; readonly secret: string } | null {
  const parts = rawToken.split(".");
  if (parts.length !== 3) return null;
  const prefix = parts[0];
  const entityId = parts[1];
  const secret = parts[2];
  if (
    prefix !== expectedPrefix ||
    !entityId ||
    !secret ||
    !isValidUuid(entityId) ||
    !TOKEN_SECRET_RE.test(secret)
  ) {
    return null;
  }
  return { entityId, secret };
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, max: number, key: K, value: V): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

type WaitlistStatus = "waiting" | "notified" | "claimed" | "expired";
type TicketLifecycleStatus =
  | "valid"
  | "transfer_pending"
  | "listed_for_resale"
  | "transferred"
  | "checked_in"
  | "revoked"
  | "refunded";
type TransferStatus = "pending" | "accepted" | "cancelled" | "expired";
type ResaleListingStatus = "active" | "reserved" | "sold" | "cancelled";

export interface WaitlistResaleEventSeed {
  readonly eventId: string;
  readonly organizationId: string;
  readonly slug: string;
  readonly title: string;
  /** Tope de reventa en basis points sobre el valor nominal (`1..10_000`, default `10_000` = 100% face-value cap). */
  readonly resaleMaxCapBps?: number | undefined;
  readonly allowResale?: boolean | undefined;
  readonly allowTransfer?: boolean | undefined;
  readonly keyVersion?: number | undefined;
  readonly signingKeyPair?: EventSigningKeyPair | undefined;
}

interface StoredWaitlistResaleEvent {
  readonly eventId: string;
  readonly organizationId: string;
  readonly slug: string;
  readonly title: string;
  readonly resaleMaxCapBps: BasisPoints;
  readonly allowResale: boolean;
  readonly allowTransfer: boolean;
  readonly keyVersion: number;
  signingKeyPair: EventSigningKeyPair | null;
}

export interface WaitlistResaleTicketSeed {
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly ownerEmail: string;
  readonly holderName: string;
  readonly ticketTypeKind: LineItemKind;
  readonly tierName: string;
  readonly seatLabel?: string | null | undefined;
  readonly faceValueCents: Cents;
  readonly maxResaleCents?: Cents | null | undefined;
  readonly allowTransfer?: boolean | undefined;
  readonly allowResale?: boolean | undefined;
  readonly keyVersion?: number | undefined;
  readonly qrNonceB64Url: string;
  readonly qrPayload: string;
  readonly status?: TicketLifecycleStatus | undefined;
  readonly parentTicketId?: string | null | undefined;
  readonly createdAtMs?: number | undefined;
}

export interface StoredManagedTicket {
  readonly ticketId: string;
  readonly parentTicketId: string | null;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly ownerEmailNormalized: string;
  readonly holderName: string;
  readonly ticketTypeKind: LineItemKind;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly faceValueCents: Cents;
  readonly maxResaleCents: Cents | null;
  readonly allowTransfer: boolean;
  readonly allowResale: boolean;
  readonly keyVersion: number;
  readonly qrNonceB64Url: string;
  readonly qrPayload: string;
  status: TicketLifecycleStatus;
  activeTransferId: string | null;
  activeResaleListingId: string | null;
  readonly createdAtMs: number;
  updatedAtMs: number;
}

interface StoredWaitlistEntry {
  readonly entryId: string;
  readonly eventId: string;
  readonly releaseId: string | null;
  readonly emailNormalized: string;
  readonly phoneE164: string | null;
  readonly fullName: string | null;
  readonly qty: number;
  readonly joinedAtMs: number;
  readonly sequence: number;
  status: WaitlistStatus;
  claimId: string | null;
  /** Exclusivamente hash SHA-256 Base64URL; jamás el token en texto plano. */
  claimTokenHash: string | null;
  notifiedAtMs: number | null;
  claimExpiresAtMs: number | null;
  claimedAtMs: number | null;
  claimGrantId: string | null;
  claimHoldExpiresAtMs: number | null;
}

interface StoredTicketTransfer {
  readonly transferId: string;
  readonly ticketId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly senderUserId: string;
  readonly recipientEmailNormalized: string;
  readonly recipientName: string;
  readonly recipientPhoneE164: string | null;
  /** Exclusivamente hash SHA-256 Base64URL; jamás el token en texto plano. */
  readonly acceptTokenHash: string;
  status: TransferStatus;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  acceptedAtMs: number | null;
  acceptedByUserId: string | null;
  cancelledAtMs: number | null;
  newTicketId: string | null;
}

interface StoredResaleListing {
  readonly listingId: string;
  readonly ticketId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly sellerUserId: string;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly faceValueCents: Cents;
  readonly askingPriceCents: Cents;
  readonly maxAllowedCents: Cents;
  status: ResaleListingStatus;
  reservedUntilMs: number | null;
  pendingResaleOrderId: string | null;
  reservedBuyerUserId: string | null;
  reservedBuyerEmailNormalized: string | null;
  reservedBuyerName: string | null;
  buyerUserId: string | null;
  buyerOrderId: string | null;
  newTicketId: string | null;
  readonly createdAtMs: number;
  updatedAtMs: number;
  soldAtMs: number | null;
  cancelledAtMs: number | null;
}

interface StoredPendingResaleOrder {
  readonly resaleOrderId: string;
  readonly listingId: string;
  readonly ticketId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly sellerUserId: string;
  readonly buyerUserId: string;
  readonly buyerEmailNormalized: string;
  readonly buyerName: string;
  readonly askingPriceCents: Cents;
  readonly faceValueCents: Cents;
  readonly paymentMethod: string;
  status: "pending_payment" | "paid" | "released" | "expired";
  readonly reservedUntilMs: number;
  readonly createdAtMs: number;
  updatedAtMs: number;
  completedAtMs: number | null;
  newTicketId: string | null;
}

interface StoredRevokedNonceRecord {
  readonly eventId: string;
  readonly qrNonceB64Url: string;
  readonly oldTicketId: string;
  readonly replacedByTicketId: string;
  readonly reason: "transfer" | "resale";
  readonly revokedAtMs: number;
  readonly revokedAtIso: string;
}

interface WaitlistResaleAuditLogRecord {
  readonly id: string;
  readonly event: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly code?: string | undefined;
  readonly requestId: string;
  readonly organizationId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly actorUserId?: string | undefined;
  readonly entityType: "waitlist" | "transfer" | "resale" | "ticket";
  readonly entityId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

export interface WaitlistNotifyBatchItem {
  readonly claimId: string;
  readonly entryId: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly releaseId: string | null;
  readonly organizationId: string;
  readonly email: string;
  readonly fullName: string | null;
  readonly qty: number;
  readonly fifoPosition: number;
  readonly sequence: number;
  readonly joinedAtMs: number;
  readonly claimToken: string;
  readonly claimUrl: string;
  readonly notifiedAtIso: string;
  readonly claimExpiresAtIso: string;
}

export interface TicketNonceRevokedEvent {
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly oldTicketId: string;
  readonly newTicketId: string;
  readonly oldQrNonceB64Url: string;
  readonly newQrNonceB64Url: string;
  readonly newQrPayload: string;
  readonly newOwnerUserId: string;
  readonly newOwnerEmailNormalized: string;
  readonly newHolderName: string;
  readonly ticketTypeKind: LineItemKind;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly reason: "transfer" | "resale";
  readonly walletRevokeReason: "transfer";
  readonly revokedAtMs: number;
  readonly revokedAtIso: string;
}

export interface PublicResaleListingDto {
  readonly listingId: string;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly faceValueCents: number;
  readonly askingPriceCents: number;
  readonly status: "active";
}

export interface ResalePurchaseResponseDto {
  readonly status: "pending_payment";
  readonly resaleOrderId: string;
  readonly listingId: string;
  readonly eventId: string;
  readonly ticketId: string;
  readonly buyerUserId: string;
  readonly holderName: string;
  readonly askingPriceCents: number;
  readonly faceValueCents: number;
  readonly currency: "MXN";
  readonly paymentMethod: string;
  readonly reservedUntilIso: string;
  readonly idempotentReplay: boolean;
}

type CompleteResalePurchaseResult =
  | {
      readonly ok: true;
      readonly idempotentReplay: boolean;
      readonly resaleOrderId: string;
      readonly listingId: string;
      readonly status: "sold";
      readonly oldTicketId: string;
      readonly newTicketId: string;
      readonly eventId: string;
      readonly buyerUserId: string;
      readonly holderName: string;
      readonly askingPriceCents: number;
      readonly faceValueCents: number;
      readonly currency: "MXN";
      readonly keyVersion: number;
      readonly qrNonce: string;
      readonly qrPayload: string;
      readonly oldQrNonceRevoked: true;
      readonly purchasedAtIso: string;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 422 | 503;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface WaitlistResaleController {
  completeResalePurchaseFromWebhook(input: {
    readonly resaleOrderId: string;
    readonly receivedAmountCents?: Cents | undefined;
    readonly currency?: string | undefined;
    readonly paidAtMs?: number | undefined;
    readonly env?: Env | undefined;
    readonly requestId?: string | undefined;
  }): Promise<CompleteResalePurchaseResult>;
  releaseResaleReservation(input: {
    readonly resaleOrderId: string;
    readonly reason?: "payment_failed" | "payment_cancelled" | "expired" | undefined;
    readonly nowMs?: number | undefined;
    readonly requestId?: string | undefined;
  }): { readonly released: boolean; readonly listingId?: string | undefined };
}

export interface EventSigningKeyMaterial {
  readonly keyVersion: number;
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicKeySpkiB64Url: string;
}

export interface WaitlistResaleStore {
  registerEvent(seed: WaitlistResaleEventSeed): StoredWaitlistResaleEvent;
  getEvent(eventId: string): StoredWaitlistResaleEvent | null;
  getEventPublicKeys(eventId: string): ReadonlyMap<number, CryptoKey>;
  seedTicket(seed: WaitlistResaleTicketSeed): StoredManagedTicket;
  getTicketById(ticketId: string): StoredManagedTicket | null;
  listTicketsByOwner(input: {
    readonly userId?: string | null | undefined;
    readonly emailNormalized?: string | null | undefined;
  }): readonly StoredManagedTicket[];
  markTicketCheckedIn(ticketId: string, atMs?: number): boolean;
  revokeTicket(ticketId: string, status: "revoked" | "refunded", atMs?: number): boolean;
  joinWaitlist(input: {
    readonly eventId: string;
    readonly releaseId: string | null;
    readonly emailNormalized: string;
    readonly phoneE164: string | null;
    readonly fullName: string | null;
    readonly qty: number;
    readonly nowMs: number;
  }): {
    readonly entry: StoredWaitlistEntry;
    readonly position: number;
    readonly idempotent: boolean;
  };
  getWaitlistEntryById(entryId: string): StoredWaitlistEntry | null;
  expireNotifiedWaitlistEntries(eventId: string, nowMs: number): number;
  selectNextWaitingEntries(
    eventId: string,
    releaseId: string | null,
    limit: number,
  ): readonly StoredWaitlistEntry[];
  saveTransfer(transfer: StoredTicketTransfer): StoredTicketTransfer;
  getTransferById(transferId: string): StoredTicketTransfer | null;
  createResaleListing(input: {
    readonly listingId: string;
    readonly ticket: StoredManagedTicket;
    readonly askingPriceCents: Cents;
    readonly maxAllowedCents: Cents;
    readonly nowMs: number;
  }): StoredResaleListing;
  getResaleListingById(listingId: string, nowMs?: number): StoredResaleListing | null;
  listActiveResaleListings(eventId: string, nowMs?: number): readonly StoredResaleListing[];
  createPendingResaleOrder(order: StoredPendingResaleOrder): StoredPendingResaleOrder;
  getPendingResaleOrderById(resaleOrderId: string): StoredPendingResaleOrder | null;
  releaseExpiredResaleReservations(nowMs: number, listingId?: string): number;
  recordRevokedNonce(record: StoredRevokedNonceRecord): void;
  isNonceRevoked(eventId: string, qrNonceB64Url: string): boolean;
  getRevokedNonce(eventId: string, qrNonceB64Url: string): StoredRevokedNonceRecord | null;
  appendAuditLog(entry: WaitlistResaleAuditLogRecord): WaitlistResaleAuditLogRecord;
  listAuditLogs(): readonly WaitlistResaleAuditLogRecord[];
}

export interface WaitlistResaleRoutesOptions {
  readonly authService: AuthService;
  readonly store?: WaitlistResaleStore | undefined;
  readonly onControllerReady?: ((controller: WaitlistResaleController) => void) | undefined;
  readonly resolveEventSigningKey?:
    | ((eventId: string, env: Env | undefined) => Promise<EventSigningKeyMaterial | null>)
    | undefined;
  readonly onWaitlistBatchReady?:
    | ((items: readonly WaitlistNotifyBatchItem[]) => void | Promise<void>)
    | undefined;
  readonly onTicketNonceRevoked?:
    | ((event: TicketNonceRevokedEvent) => void | Promise<void>)
    | undefined;
  readonly turnstile?:
    | {
        readonly enforce?: boolean | undefined;
        readonly replayStore?: TurnstileReplayStore | undefined;
        readonly fetchImpl?: TurnstileFetchLike | undefined;
        readonly secretOverride?: string | undefined;
        readonly allowedHostnamesOverride?: string | undefined;
        readonly environmentOverride?: string | undefined;
      }
    | undefined;
  readonly now?: (() => number) | undefined;
}

function compareWaitlistFifo(a: StoredWaitlistEntry, b: StoredWaitlistEntry): number {
  if (a.joinedAtMs !== b.joinedAtMs) {
    return a.joinedAtMs < b.joinedAtMs ? -1 : 1;
  }
  return a.sequence - b.sequence;
}

function computeResaleMaxAllowedCents(
  event: StoredWaitlistResaleEvent,
  ticket: StoredManagedTicket,
): Cents {
  const byEventCap = roundBps(ticket.faceValueCents, event.resaleMaxCapBps);
  let cap = byEventCap < ticket.faceValueCents ? byEventCap : ticket.faceValueCents;
  if (ticket.maxResaleCents !== null && ticket.maxResaleCents < cap) {
    cap = ticket.maxResaleCents;
  }
  return cap;
}

export function createWaitlistResaleStore(): WaitlistResaleStore {
  const events = new Map<string, StoredWaitlistResaleEvent>();
  const ticketsById = new Map<string, StoredManagedTicket>();
  const waitlistEntriesById = new Map<string, StoredWaitlistEntry>();
  const waitlistActiveKeyToId = new Map<string, string>();
  const waitlistSeqByEvent = new Map<string, number>();
  const transfersById = new Map<string, StoredTicketTransfer>();
  const resaleListingsById = new Map<string, StoredResaleListing>();
  const pendingResaleOrdersById = new Map<string, StoredPendingResaleOrder>();
  const revokedNoncesByKey = new Map<string, StoredRevokedNonceRecord>();
  const auditLogs: WaitlistResaleAuditLogRecord[] = [];

  const releaseExpiredForListing = (listing: StoredResaleListing, nowMs: number): boolean => {
    if (
      listing.status !== "reserved" ||
      listing.reservedUntilMs === null ||
      nowMs < listing.reservedUntilMs
    ) {
      return false;
    }
    const pendingId = listing.pendingResaleOrderId;
    if (pendingId) {
      const pendingOrder = pendingResaleOrdersById.get(pendingId);
      if (pendingOrder && pendingOrder.status === "pending_payment") {
        pendingOrder.status = "expired";
        pendingOrder.updatedAtMs = nowMs;
      }
    }
    listing.status = "active";
    listing.reservedUntilMs = null;
    listing.pendingResaleOrderId = null;
    listing.reservedBuyerUserId = null;
    listing.reservedBuyerEmailNormalized = null;
    listing.reservedBuyerName = null;
    listing.updatedAtMs = nowMs;
    return true;
  };

  const cancelActiveWorkflowsForTicket = (ticket: StoredManagedTicket, nowMs: number): void => {
    if (ticket.activeTransferId) {
      const transfer = transfersById.get(ticket.activeTransferId);
      if (transfer && transfer.status === "pending") {
        transfer.status = "cancelled";
        transfer.cancelledAtMs = nowMs;
      }
      ticket.activeTransferId = null;
    }
    if (ticket.activeResaleListingId) {
      const listing = resaleListingsById.get(ticket.activeResaleListingId);
      if (listing && (listing.status === "active" || listing.status === "reserved")) {
        if (listing.pendingResaleOrderId) {
          const pending = pendingResaleOrdersById.get(listing.pendingResaleOrderId);
          if (pending && pending.status === "pending_payment") {
            pending.status = "released";
            pending.updatedAtMs = nowMs;
          }
        }
        listing.status = "cancelled";
        listing.cancelledAtMs = nowMs;
        listing.reservedUntilMs = null;
        listing.pendingResaleOrderId = null;
        listing.reservedBuyerUserId = null;
        listing.reservedBuyerEmailNormalized = null;
        listing.reservedBuyerName = null;
        listing.updatedAtMs = nowMs;
      }
      ticket.activeResaleListingId = null;
    }
  };

  const waitlistDedupKey = (eventId: string, releaseId: string | null, emailNormalized: string): string =>
    `${eventId}::${releaseId ?? "*"}::${emailNormalized}`;

  const nonceKey = (eventId: string, qrNonceB64Url: string): string =>
    `${eventId}::${qrNonceB64Url}`;

  const computeWaitingPosition = (target: StoredWaitlistEntry): number => {
    const sameQueue: StoredWaitlistEntry[] = [];
    for (const item of waitlistEntriesById.values()) {
      if (
        item.eventId === target.eventId &&
        item.releaseId === target.releaseId &&
        item.status === "waiting"
      ) {
        sameQueue.push(item);
      }
    }
    sameQueue.sort(compareWaitlistFifo);
    const idx = sameQueue.findIndex((item) => item.entryId === target.entryId);
    return idx >= 0 ? idx + 1 : 0;
  };

  return {
    registerEvent(seed) {
      if (!isValidUuid(seed.eventId) || !isValidUuid(seed.organizationId)) {
        throw new RangeError("eventId y organizationId deben ser UUID válidos.");
      }
      const rawCapBps = seed.resaleMaxCapBps ?? 10_000;
      if (!Number.isSafeInteger(rawCapBps) || rawCapBps < 1 || rawCapBps > Number(MAX_BPS)) {
        throw new RangeError(
          `resaleMaxCapBps fuera de rango [1..10000] (jamás se permite sobreprecio > 100%): ${rawCapBps}`,
        );
      }
      const keyVersion = seed.keyVersion ?? 1;
      if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 32767) {
        throw new RangeError(`keyVersion inválido: ${keyVersion}`);
      }
      const record: StoredWaitlistResaleEvent = {
        eventId: seed.eventId,
        organizationId: seed.organizationId,
        slug: seed.slug.trim().toLowerCase(),
        title: seed.title.trim(),
        resaleMaxCapBps: basisPoints(rawCapBps),
        allowResale: seed.allowResale ?? true,
        allowTransfer: seed.allowTransfer ?? true,
        keyVersion,
        signingKeyPair: seed.signingKeyPair ?? null,
      };
      events.set(record.eventId, record);
      return record;
    },

    getEvent(eventId) {
      return events.get(eventId) ?? null;
    },

    getEventPublicKeys(eventId) {
      const ev = events.get(eventId);
      const out = new Map<number, CryptoKey>();
      if (ev?.signingKeyPair) {
        out.set(ev.keyVersion, ev.signingKeyPair.publicKey);
      }
      return out;
    },

    seedTicket(seed) {
      if (
        !isValidUuid(seed.ticketId) ||
        !isValidUuid(seed.orderId) ||
        !isValidUuid(seed.eventId) ||
        !isValidUuid(seed.organizationId) ||
        !isValidUuid(seed.ownerUserId)
      ) {
        throw new RangeError("Identificadores UUID de boleto inválidos.");
      }
      const ownerEmailNormalized = normalizeAndValidateEmail(seed.ownerEmail);
      if (!ownerEmailNormalized) {
        throw new RangeError("ownerEmail inválido al sembrar boleto.");
      }
      const nonceBytes = decodeBase64UrlStrict(seed.qrNonceB64Url);
      if (!nonceBytes || nonceBytes.byteLength !== 8) {
        throw new RangeError("qrNonceB64Url debe representar exactamente 8 bytes Base64URL.");
      }
      const faceValue = cents(seed.faceValueCents);
      const maxResale =
        seed.maxResaleCents !== undefined && seed.maxResaleCents !== null
          ? cents(seed.maxResaleCents)
          : null;
      if (maxResale !== null && maxResale > faceValue) {
        throw new RangeError("maxResaleCents no puede exceder faceValueCents.");
      }
      const createdAtMs = seed.createdAtMs ?? Date.now();
      const record: StoredManagedTicket = {
        ticketId: seed.ticketId,
        parentTicketId: seed.parentTicketId ?? null,
        orderId: seed.orderId,
        eventId: seed.eventId,
        organizationId: seed.organizationId,
        ownerUserId: seed.ownerUserId,
        ownerEmailNormalized,
        holderName: seed.holderName.trim(),
        ticketTypeKind: seed.ticketTypeKind,
        tierName: seed.tierName.trim(),
        seatLabel: seed.seatLabel ?? null,
        faceValueCents: faceValue,
        maxResaleCents: maxResale,
        allowTransfer: seed.allowTransfer ?? true,
        allowResale: seed.allowResale ?? true,
        keyVersion: seed.keyVersion ?? 1,
        qrNonceB64Url: seed.qrNonceB64Url,
        qrPayload: seed.qrPayload,
        status: seed.status ?? "valid",
        activeTransferId: null,
        activeResaleListingId: null,
        createdAtMs,
        updatedAtMs: createdAtMs,
      };
      ticketsById.set(record.ticketId, record);
      return record;
    },

    getTicketById(ticketId) {
      return ticketsById.get(ticketId) ?? null;
    },

    listTicketsByOwner(input) {
      const targetUserId = input.userId?.trim() || null;
      const targetEmail = input.emailNormalized?.trim().toLowerCase() || null;
      if (!targetUserId && !targetEmail) return [];
      const out: StoredManagedTicket[] = [];
      for (const ticket of ticketsById.values()) {
        if (
          (targetUserId && ticket.ownerUserId === targetUserId) ||
          (targetEmail && ticket.ownerEmailNormalized === targetEmail)
        ) {
          out.push(ticket);
        }
      }
      return out;
    },

    markTicketCheckedIn(ticketId, atMs) {
      const ticket = ticketsById.get(ticketId);
      if (!ticket) return false;
      const now = atMs ?? Date.now();
      cancelActiveWorkflowsForTicket(ticket, now);
      ticket.status = "checked_in";
      ticket.updatedAtMs = now;
      return true;
    },

    revokeTicket(ticketId, status, atMs) {
      const ticket = ticketsById.get(ticketId);
      if (!ticket) return false;
      const now = atMs ?? Date.now();
      cancelActiveWorkflowsForTicket(ticket, now);
      ticket.status = status;
      ticket.updatedAtMs = now;
      return true;
    },

    joinWaitlist(input) {
      const dedupKey = waitlistDedupKey(input.eventId, input.releaseId, input.emailNormalized);
      const existingId = waitlistActiveKeyToId.get(dedupKey);
      if (existingId) {
        const existing = waitlistEntriesById.get(existingId);
        if (existing) {
          // Expiración perezosa de claims vencidos
          if (
            existing.status === "notified" &&
            existing.claimExpiresAtMs !== null &&
            input.nowMs >= existing.claimExpiresAtMs
          ) {
            existing.status = "expired";
          }
          if (existing.status !== "expired") {
            return {
              entry: existing,
              position: existing.status === "waiting" ? computeWaitingPosition(existing) : 0,
              idempotent: true,
            };
          }
        }
      }

      const nextSeq = (waitlistSeqByEvent.get(input.eventId) ?? 0) + 1;
      waitlistSeqByEvent.set(input.eventId, nextSeq);

      const entry: StoredWaitlistEntry = {
        entryId: generateUuidV7(input.nowMs),
        eventId: input.eventId,
        releaseId: input.releaseId,
        emailNormalized: input.emailNormalized,
        phoneE164: input.phoneE164,
        fullName: input.fullName,
        qty: input.qty,
        joinedAtMs: input.nowMs,
        sequence: nextSeq,
        status: "waiting",
        claimId: null,
        claimTokenHash: null,
        notifiedAtMs: null,
        claimExpiresAtMs: null,
        claimedAtMs: null,
        claimGrantId: null,
        claimHoldExpiresAtMs: null,
      };

      setBoundedMapEntry(waitlistEntriesById, MAX_WAITLIST_ENTRIES, entry.entryId, entry);
      setBoundedMapEntry(waitlistActiveKeyToId, MAX_WAITLIST_ENTRIES, dedupKey, entry.entryId);

      return {
        entry,
        position: computeWaitingPosition(entry),
        idempotent: false,
      };
    },

    getWaitlistEntryById(entryId) {
      return waitlistEntriesById.get(entryId) ?? null;
    },

    expireNotifiedWaitlistEntries(eventId, nowMs) {
      let expired = 0;
      for (const entry of waitlistEntriesById.values()) {
        if (
          entry.eventId === eventId &&
          entry.status === "notified" &&
          entry.claimExpiresAtMs !== null &&
          nowMs >= entry.claimExpiresAtMs
        ) {
          entry.status = "expired";
          expired += 1;
        }
      }
      return expired;
    },

    selectNextWaitingEntries(eventId, releaseId, limit) {
      const candidates: StoredWaitlistEntry[] = [];
      for (const entry of waitlistEntriesById.values()) {
        if (entry.eventId !== eventId || entry.status !== "waiting") continue;
        if (releaseId !== null && entry.releaseId !== releaseId) continue;
        candidates.push(entry);
      }
      candidates.sort(compareWaitlistFifo);
      return candidates.slice(0, limit);
    },

    saveTransfer(transfer) {
      setBoundedMapEntry(transfersById, MAX_TRANSFERS, transfer.transferId, transfer);
      return transfer;
    },

    getTransferById(transferId) {
      return transfersById.get(transferId) ?? null;
    },

    createResaleListing(input) {
      // Defensa en profundidad: réplica física del CONSTRAINT chk_resale_face_cap de PostgreSQL
      if (input.ticket.faceValueCents <= 0n || input.askingPriceCents <= 0n) {
        throw new RangeError("RESALE_PRICE_MUST_BE_POSITIVE");
      }
      if (input.maxAllowedCents > input.ticket.faceValueCents) {
        throw new RangeError("RESALE_MAX_ALLOWED_EXCEEDS_FACE_VALUE");
      }
      if (input.askingPriceCents > input.maxAllowedCents) {
        throw new RangeError("RESALE_FACE_VALUE_CAP_EXCEEDED");
      }

      const listing: StoredResaleListing = {
        listingId: input.listingId,
        ticketId: input.ticket.ticketId,
        eventId: input.ticket.eventId,
        organizationId: input.ticket.organizationId,
        sellerUserId: input.ticket.ownerUserId,
        tierName: input.ticket.tierName,
        seatLabel: input.ticket.seatLabel,
        faceValueCents: input.ticket.faceValueCents,
        askingPriceCents: input.askingPriceCents,
        maxAllowedCents: input.maxAllowedCents,
        status: "active",
        reservedUntilMs: null,
        pendingResaleOrderId: null,
        reservedBuyerUserId: null,
        reservedBuyerEmailNormalized: null,
        reservedBuyerName: null,
        buyerUserId: null,
        buyerOrderId: null,
        newTicketId: null,
        createdAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
        soldAtMs: null,
        cancelledAtMs: null,
      };
      setBoundedMapEntry(resaleListingsById, MAX_RESALE_LISTINGS, listing.listingId, listing);
      return listing;
    },

    getResaleListingById(listingId, nowMs) {
      const listing = resaleListingsById.get(listingId) ?? null;
      if (listing && nowMs !== undefined) {
        releaseExpiredForListing(listing, nowMs);
      }
      return listing;
    },

    listActiveResaleListings(eventId, nowMs) {
      const out: StoredResaleListing[] = [];
      for (const listing of resaleListingsById.values()) {
        if (listing.eventId !== eventId) continue;
        if (nowMs !== undefined) {
          releaseExpiredForListing(listing, nowMs);
        }
        if (listing.status === "active") {
          out.push(listing);
        }
      }
      out.sort((a, b) => {
        if (a.askingPriceCents !== b.askingPriceCents) {
          return a.askingPriceCents < b.askingPriceCents ? -1 : 1;
        }
        return a.createdAtMs - b.createdAtMs;
      });
      return out;
    },

    createPendingResaleOrder(order) {
      setBoundedMapEntry(pendingResaleOrdersById, MAX_RESALE_LISTINGS, order.resaleOrderId, order);
      return order;
    },

    getPendingResaleOrderById(resaleOrderId) {
      return pendingResaleOrdersById.get(resaleOrderId) ?? null;
    },

    releaseExpiredResaleReservations(nowMs, listingId) {
      if (listingId !== undefined) {
        const listing = resaleListingsById.get(listingId);
        return listing && releaseExpiredForListing(listing, nowMs) ? 1 : 0;
      }
      let released = 0;
      for (const listing of resaleListingsById.values()) {
        if (releaseExpiredForListing(listing, nowMs)) {
          released += 1;
        }
      }
      return released;
    },

    recordRevokedNonce(record) {
      revokedNoncesByKey.set(nonceKey(record.eventId, record.qrNonceB64Url), record);
    },

    isNonceRevoked(eventId, qrNonceB64Url) {
      return revokedNoncesByKey.has(nonceKey(eventId, qrNonceB64Url));
    },

    getRevokedNonce(eventId, qrNonceB64Url) {
      return revokedNoncesByKey.get(nonceKey(eventId, qrNonceB64Url)) ?? null;
    },

    appendAuditLog(entry) {
      auditLogs.unshift(entry);
      if (auditLogs.length > MAX_AUDIT_LOGS) {
        auditLogs.length = MAX_AUDIT_LOGS;
      }
      return entry;
    },

    listAuditLogs() {
      return auditLogs;
    },
  };
}

function setPrivateNoStoreHeaders(c: Context<AuthAppEnv>): void {
  c.header("Cache-Control", "private, no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

function waitlistResaleError(
  c: Context<AuthAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  setPrivateNoStoreHeaders(c);
  return authErrorResponse(c, status, code, message, retryable, details);
}

function emitSafeWaitlistResaleLog(entry: WaitlistResaleAuditLogRecord): void {
  // Log JSON estructurado: JAMÁS incluir emails, teléfonos, nombres, tokens planos, qrPayload ni secretos (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-api-core",
    domain: "waitlist-resale",
    ...entry,
  });
  if (entry.outcome === "deny" || entry.outcome === "error") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

async function readStrictJsonBody(
  c: Context<AuthAppEnv>,
  allowedKeys: ReadonlySet<string>,
  options?: { readonly allowEmpty?: boolean | undefined },
): Promise<
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response }
> {
  const rawText = await c.req.text();
  if (rawText.length > MAX_REQUEST_BODY_BYTES) {
    return {
      ok: false,
      response: waitlistResaleError(
        c,
        413,
        "PAYLOAD_TOO_LARGE",
        "El cuerpo de la solicitud excede el tamaño máximo permitido.",
        false,
      ),
    };
  }
  if (rawText.trim().length === 0) {
    if (options?.allowEmpty) {
      return { ok: true, data: {} };
    }
    return {
      ok: false,
      response: waitlistResaleError(c, 400, "VALIDATION_ERROR", "Cuerpo JSON requerido.", false),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: waitlistResaleError(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false),
    };
  }
  const strictObj = parseStrictJsonObject(parsed, allowedKeys);
  if (!strictObj) {
    return {
      ok: false,
      response: waitlistResaleError(
        c,
        400,
        "VALIDATION_ERROR",
        "El cuerpo JSON contiene campos no permitidos o formato inválido.",
        false,
      ),
    };
  }
  return { ok: true, data: strictObj };
}

async function derivePublicKeyFromPkcs8(
  pkcs8Bytes: Uint8Array,
): Promise<{ readonly publicKey: CryptoKey; readonly publicKeySpkiB64Url: string }> {
  const extractablePrivate = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(pkcs8Bytes),
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", extractablePrivate);
  if (typeof jwk.x !== "string" || jwk.x.length === 0) {
    throw new Error("ED25519_PUBLIC_KEY_DERIVE_FAILED");
  }
  const extractablePub = await globalThis.crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x, ext: true },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", extractablePub));
  const publicKey = await globalThis.crypto.subtle.importKey(
    "spki",
    new Uint8Array(spki),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return {
    publicKey,
    publicKeySpkiB64Url: encodeBase64Url(spki),
  };
}

function generateDistinctQrNonceBytes(
  store: WaitlistResaleStore,
  eventId: string,
  previousNonceB64Url: string,
): Uint8Array {
  // El protocolo QR Ed25519 v1 (`@eventos/ticketing-domain` + `security-and-compliance.md §2.1`)
  // usa nonces canónicos CSPRNG de 8 bytes (11 chars Base64URL) únicos por emisión.
  // Mezclamos 16 bytes CSPRNG (dos bloques independientes XOReados) para garantizar entropía fresca
  // sin colisión con el nonce previo ni con nonces revocados del evento.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const entropy = new Uint8Array(16);
    globalThis.crypto.getRandomValues(entropy);
    const candidate = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) {
      candidate[i] = (entropy[i] ?? 0) ^ (entropy[i + 8] ?? 0);
    }
    const candidateB64 = encodeBase64Url(candidate);
    if (candidateB64 !== previousNonceB64Url && !store.isNonceRevoked(eventId, candidateB64)) {
      return candidate;
    }
  }
  return generateQrNonce();
}

interface CompletedPurchaseEntry {
  readonly fingerprint: string;
  readonly response: ResalePurchaseResponseDto;
}

interface InFlightPurchaseEntry {
  readonly fingerprint: string;
  readonly promise: Promise<ResalePurchaseResponseDto>;
}

/**
 * Crea las rutas de Waitlist FIFO, Transferencia 1-a-1 Ed25519 y Reventa Oficial Face-Value Cap,
 * montables bajo `/api/v1` en `apps/api-core/src/index.ts`.
 */
export function createWaitlistResaleRoutes(
  options: WaitlistResaleRoutesOptions,
): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const store = options.store ?? createWaitlistResaleStore();
  const nowFn = options.now ?? (() => Date.now());
  const defaultTurnstileReplayStore =
    options.turnstile?.replayStore ?? new InMemoryTurnstileReplayStore();

  // Candados síncronos anti-TOCTOU y deduplicación acotada
  const inFlightTicketIds = new Set<string>();
  const inFlightListingIds = new Set<string>();
  const inFlightNotifyEventIds = new Set<string>();
  const completedPurchases = new Map<string, CompletedPurchaseEntry>();
  const inFlightPurchases = new Map<string, InFlightPurchaseEntry>();
  const devEphemeralKeyCount = new Set<string>();

  const recordAudit = (
    c: Context<AuthAppEnv>,
    entry: Omit<WaitlistResaleAuditLogRecord, "id" | "requestId" | "timestamp">,
    nowMs: number,
  ): WaitlistResaleAuditLogRecord => {
    const full: WaitlistResaleAuditLogRecord = {
      id: generateUuidV7(nowMs),
      requestId: c.get("requestId") ?? generateUuidV7(nowMs),
      timestamp: new Date(nowMs).toISOString(),
      ...entry,
    };
    store.appendAuditLog(full);
    emitSafeWaitlistResaleLog(full);
    return full;
  };

  const reconcileExpiredTransferForTicket = (ticket: StoredManagedTicket, nowMs: number): void => {
    if (ticket.status !== "transfer_pending" || !ticket.activeTransferId) return;
    const transfer = store.getTransferById(ticket.activeTransferId);
    if (!transfer) {
      ticket.status = "valid";
      ticket.activeTransferId = null;
      ticket.updatedAtMs = nowMs;
      return;
    }
    if (transfer.status === "pending" && nowMs >= transfer.expiresAtMs) {
      transfer.status = "expired";
      ticket.status = "valid";
      ticket.activeTransferId = null;
      ticket.updatedAtMs = nowMs;
    }
  };

  const resolveSigningKeyForEvent = async (
    eventId: string,
    env: Env | undefined,
  ): Promise<EventSigningKeyMaterial | null> => {
    if (options.resolveEventSigningKey) {
      const injected = await options.resolveEventSigningKey(eventId, env);
      if (injected) return injected;
    }

    const ev = store.getEvent(eventId);
    if (!ev) return null;

    if (ev.signingKeyPair) {
      return {
        keyVersion: ev.keyVersion,
        privateKey: ev.signingKeyPair.privateKey,
        publicKey: ev.signingKeyPair.publicKey,
        publicKeySpkiB64Url: ev.signingKeyPair.publicKeySpkiB64Url,
      };
    }

    const privateKeyB64 = readOptionalEnvValue(env, "ED25519_SIGNING_PRIVATE_KEY_B64URL");
    const publicKeyB64 = readOptionalEnvValue(env, "ED25519_SIGNING_PUBLIC_KEY_B64URL");
    if (privateKeyB64) {
      const pkcs8Bytes = decodeBase64UrlStrict(privateKeyB64);
      if (!pkcs8Bytes || pkcs8Bytes.byteLength < 32) return null;
      try {
        const privateKey = await importEd25519PrivateKey(pkcs8Bytes);
        if (publicKeyB64) {
          const publicKey = await importEd25519PublicKey(publicKeyB64);
          return {
            keyVersion: ev.keyVersion,
            privateKey,
            publicKey,
            publicKeySpkiB64Url: publicKeyB64,
          };
        }
        const derived = await derivePublicKeyFromPkcs8(pkcs8Bytes);
        return {
          keyVersion: ev.keyVersion,
          privateKey,
          publicKey: derived.publicKey,
          publicKeySpkiB64Url: derived.publicKeySpkiB64Url,
        };
      } catch {
        return null;
      }
    }

    // Fail-closed por defecto fuera de development/test: jamás acuñar llave efímera en producción
    const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    if (envName !== "development" && envName !== "test") {
      return null;
    }

    if (devEphemeralKeyCount.size >= MAX_DEV_SIGNING_KEYS && !devEphemeralKeyCount.has(eventId)) {
      return null;
    }
    const generated = await generateEventSigningKeyPair();
    ev.signingKeyPair = generated;
    devEphemeralKeyCount.add(eventId);
    return {
      keyVersion: ev.keyVersion,
      privateKey: generated.privateKey,
      publicKey: generated.publicKey,
      publicKeySpkiB64Url: generated.publicKeySpkiB64Url,
    };
  };

  // ============================================================================
  // 1. WAITLIST FIFO
  // ============================================================================

  // POST /api/v1/events/:eventId/waitlist
  router.post("/events/:eventId/waitlist", async (c) => {
    setPrivateNoStoreHeaders(c);
    const eventId = c.req.param("eventId");
    if (!isValidUuid(eventId)) {
      return waitlistResaleError(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
    }

    const turnstileEnvName = (
      options.turnstile?.environmentOverride ??
      readOptionalEnvValue(c.env, "ENVIRONMENT") ??
      "production"
    ).toLowerCase();
    const isLocalDevForTurnstile =
      turnstileEnvName === "development" || turnstileEnvName === "test";
    const turnstileSecret =
      options.turnstile?.secretOverride ?? readOptionalEnvValue(c.env, "TURNSTILE_SECRET");
    const shouldVerifyTurnstile =
      options.turnstile?.enforce === true ||
      (options.turnstile?.enforce !== false &&
        (!isLocalDevForTurnstile || turnstileSecret !== undefined));

    if (shouldVerifyTurnstile) {
      const allowedHostnamesRaw =
        options.turnstile?.allowedHostnamesOverride ??
        readOptionalEnvValue(c.env, "TURNSTILE_ALLOWED_HOSTNAMES");
      const turnstileRes = await verifyTurnstileAssertion({
        token: c.req.header("X-Turnstile-Token"),
        expectedAction: "waitlist_join",
        secret: turnstileSecret,
        allowedHostnamesRaw,
        environment: turnstileEnvName,
        remoteIp: c.req.header("CF-Connecting-IP") ?? undefined,
        requestId: c.get("requestId"),
        replayStore: defaultTurnstileReplayStore,
        fetchImpl: options.turnstile?.fetchImpl,
        nowMs: nowFn(),
      });
      if (!turnstileRes.ok) {
        return waitlistResaleError(
          c,
          403,
          turnstileRes.code,
          "Verificación anti-bot Turnstile requerida o inválida.",
          true,
        );
      }
    }

    const event = store.getEvent(eventId);
    if (!event) {
      return waitlistResaleError(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const bodyResult = await readStrictJsonBody(c, WAITLIST_JOIN_BODY_KEYS);
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.data;

    const emailNormalized = normalizeAndValidateEmail(body["email"]);
    if (!emailNormalized) {
      return waitlistResaleError(
        c,
        400,
        "VALIDATION_ERROR",
        "Correo electrónico inválido para lista de espera.",
        false,
      );
    }

    const rawQty = body["qty"] ?? 1;
    if (
      typeof rawQty !== "number" ||
      !Number.isSafeInteger(rawQty) ||
      rawQty < WAITLIST_MIN_QTY ||
      rawQty > WAITLIST_MAX_QTY
    ) {
      return waitlistResaleError(
        c,
        400,
        "VALIDATION_ERROR",
        "qty debe ser un entero entre 1 y 6.",
        false,
      );
    }

    let releaseId: string | null = null;
    const rawReleaseId = body["releaseId"];
    if (rawReleaseId !== undefined && rawReleaseId !== null) {
      if (typeof rawReleaseId !== "string" || !isValidUuid(rawReleaseId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "releaseId UUID inválido.", false);
      }
      releaseId = rawReleaseId;
    }

    let phoneE164: string | null = null;
    const rawPhone = body["phoneE164"];
    if (rawPhone !== undefined && rawPhone !== null && rawPhone !== "") {
      const cleanPhone = normalizeCleanText(rawPhone, 20);
      if (!cleanPhone || !E164_PHONE_RE.test(cleanPhone)) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "phoneE164 debe cumplir formato E.164.",
          false,
        );
      }
      phoneE164 = cleanPhone;
    }

    let fullName: string | null = null;
    const rawFullName = body["fullName"];
    if (rawFullName !== undefined && rawFullName !== null) {
      const cleanName = normalizeCleanText(rawFullName, 120);
      if (!cleanName) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "fullName inválido (1..120 caracteres sin caracteres de control).",
          false,
        );
      }
      fullName = cleanName;
    }

    const nowMs = nowFn();
    const { entry, position, idempotent } = store.joinWaitlist({
      eventId,
      releaseId,
      emailNormalized,
      phoneE164,
      fullName,
      qty: rawQty,
      nowMs,
    });

    recordAudit(
      c,
      {
        event: idempotent ? "waitlist.join.idempotent" : "waitlist.join.created",
        outcome: "allow",
        organizationId: event.organizationId,
        eventId,
        entityType: "waitlist",
        entityId: entry.entryId,
        metadata: {
          releaseId: entry.releaseId,
          qty: entry.qty,
          sequence: entry.sequence,
          status: entry.status,
        },
      },
      nowMs,
    );

    return c.json(
      {
        entryId: entry.entryId,
        eventId: entry.eventId,
        releaseId: entry.releaseId,
        qty: entry.qty,
        status: entry.status,
        sequence: entry.sequence,
        position,
        joinedAtMs: entry.joinedAtMs,
        joinedAtIso: new Date(entry.joinedAtMs).toISOString(),
        idempotent,
      },
      idempotent ? 200 : 201,
    );
  });

  // POST /api/v1/events/:eventId/waitlist/claim
  router.post("/events/:eventId/waitlist/claim", async (c) => {
    setPrivateNoStoreHeaders(c);
    const eventId = c.req.param("eventId");
    if (!isValidUuid(eventId)) {
      return waitlistResaleError(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
    }

    const bodyResult = await readStrictJsonBody(c, WAITLIST_CLAIM_BODY_KEYS);
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.data;

    const rawClaimToken = normalizeCleanText(body["claimToken"], 256);
    if (!rawClaimToken) {
      return waitlistResaleError(
        c,
        400,
        "VALIDATION_ERROR",
        "claimToken es obligatorio.",
        false,
      );
    }

    const rawEntryId = body["entryId"];
    let explicitEntryId: string | null = null;
    if (rawEntryId !== undefined && rawEntryId !== null) {
      if (typeof rawEntryId !== "string" || !isValidUuid(rawEntryId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "entryId UUID inválido.", false);
      }
      explicitEntryId = rawEntryId;
    }

    const parsedToken = parsePrefixedToken(rawClaimToken, "wlc1");
    const candidateEntryId = parsedToken?.entityId ?? DUMMY_UUID;
    const entry = parsedToken ? store.getWaitlistEntryById(parsedToken.entityId) : null;
    const expectedHash = entry?.claimTokenHash ?? DUMMY_SHA256_B64URL;

    // Verificación criptográfica vinculada a (eventId, entryId) en tiempo constante
    const providedHash = await sha256Base64Url(
      `waitlist-claim:v1:${eventId}:${candidateEntryId}:${rawClaimToken}`,
    );
    const hashMatches = await timingSafeEqualString(providedHash, expectedHash);
    const entryIdMatches =
      explicitEntryId === null || (parsedToken !== null && explicitEntryId === parsedToken.entityId);

    const nowMs = nowFn();
    if (
      !parsedToken ||
      !entry ||
      entry.eventId !== eventId ||
      !entry.claimTokenHash ||
      !entryIdMatches ||
      !hashMatches
    ) {
      recordAudit(
        c,
        {
          event: "waitlist.claim.denied",
          outcome: "deny",
          code: "WAITLIST_CLAIM_INVALID",
          eventId,
          entityType: "waitlist",
          entityId: parsedToken?.entityId ?? DUMMY_UUID,
          metadata: { reason: "invalid_token_or_binding" },
        },
        nowMs,
      );
      return waitlistResaleError(
        c,
        403,
        "WAITLIST_CLAIM_INVALID",
        "El enlace de acceso prioritario es inválido o no corresponde a este evento.",
        false,
      );
    }

    // SECCIÓN CRÍTICA SÍNCRONA (cero `await` entre lectura de estado y mutación single-use)
    if (entry.status === "claimed") {
      recordAudit(
        c,
        {
          event: "waitlist.claim.already_used",
          outcome: "deny",
          code: "WAITLIST_CLAIM_ALREADY_USED",
          eventId,
          entityType: "waitlist",
          entityId: entry.entryId,
          metadata: { claimId: entry.claimId },
        },
        nowMs,
      );
      return waitlistResaleError(
        c,
        409,
        "WAITLIST_CLAIM_ALREADY_USED",
        "Este enlace de lista de espera ya fue canjeado.",
        false,
      );
    }

    if (
      entry.status === "expired" ||
      entry.claimExpiresAtMs === null ||
      nowMs >= entry.claimExpiresAtMs
    ) {
      entry.status = "expired";
      recordAudit(
        c,
        {
          event: "waitlist.claim.expired",
          outcome: "deny",
          code: "WAITLIST_CLAIM_EXPIRED",
          eventId,
          entityType: "waitlist",
          entityId: entry.entryId,
          metadata: { claimId: entry.claimId },
        },
        nowMs,
      );
      return waitlistResaleError(
        c,
        410,
        "WAITLIST_CLAIM_EXPIRED",
        "La ventana de 30 minutos para canjear tu lugar en lista de espera expiró.",
        false,
      );
    }

    if (entry.status !== "notified") {
      return waitlistResaleError(
        c,
        403,
        "WAITLIST_CLAIM_INVALID",
        "La entrada de lista de espera no tiene un enlace activo.",
        false,
      );
    }

    const claimGrantId = generateUuidV7(nowMs);
    const holdExpiresAtMs = nowMs + WAITLIST_CLAIM_HOLD_MS;
    entry.status = "claimed";
    entry.claimedAtMs = nowMs;
    entry.claimGrantId = claimGrantId;
    entry.claimHoldExpiresAtMs = holdExpiresAtMs;

    recordAudit(
      c,
      {
        event: "waitlist.claim.accepted",
        outcome: "allow",
        eventId,
        entityType: "waitlist",
        entityId: entry.entryId,
        metadata: {
          claimId: entry.claimId,
          claimGrantId,
          releaseId: entry.releaseId,
          qty: entry.qty,
        },
      },
      nowMs,
    );

    return c.json(
      {
        claimed: true,
        claimGrantId,
        claimId: entry.claimId,
        entryId: entry.entryId,
        eventId: entry.eventId,
        releaseId: entry.releaseId,
        qty: entry.qty,
        status: entry.status,
        claimedAtIso: new Date(nowMs).toISOString(),
        holdExpiresAtIso: new Date(holdExpiresAtMs).toISOString(),
      },
      200,
    );
  });

  // POST /api/v1/studio/orgs/:orgId/events/:eventId/waitlist/notify-next
  router.post(
    "/studio/orgs/:orgId/events/:eventId/waitlist/notify-next",
    requireOrgPermission(options.authService, { permission: "events:write" }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const user = c.get("authUser");

      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(eventId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
      }

      const event = store.getEvent(eventId);
      if (!event) {
        return waitlistResaleError(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
      }
      if (event.organizationId !== orgId) {
        recordAudit(
          c,
          {
            event: "waitlist.notify_next.cross_org_denied",
            outcome: "deny",
            code: "RBAC_FORBIDDEN",
            organizationId: orgId,
            eventId,
            actorUserId: user.id,
            entityType: "waitlist",
            entityId: eventId,
            metadata: { reason: "event_org_mismatch" },
          },
          nowFn(),
        );
        return waitlistResaleError(
          c,
          403,
          "RBAC_FORBIDDEN",
          "No puedes operar la lista de espera de un evento perteneciente a otra organización.",
          false,
        );
      }

      const bodyResult = await readStrictJsonBody(c, WAITLIST_NOTIFY_BODY_KEYS, {
        allowEmpty: true,
      });
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;

      const rawCount = body["count"] ?? 1;
      if (
        typeof rawCount !== "number" ||
        !Number.isSafeInteger(rawCount) ||
        rawCount < 1 ||
        rawCount > WAITLIST_NOTIFY_MAX_BATCH
      ) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "count debe ser un entero entre 1 y 100.",
          false,
        );
      }

      let releaseId: string | null = null;
      const rawReleaseId = body["releaseId"];
      if (rawReleaseId !== undefined && rawReleaseId !== null) {
        if (typeof rawReleaseId !== "string" || !isValidUuid(rawReleaseId)) {
          return waitlistResaleError(c, 400, "VALIDATION_ERROR", "releaseId UUID inválido.", false);
        }
        releaseId = rawReleaseId;
      }

      const rawTtl = body["ttlSeconds"] ?? WAITLIST_MAX_TTL_SECONDS;
      if (
        typeof rawTtl !== "number" ||
        !Number.isSafeInteger(rawTtl) ||
        rawTtl < WAITLIST_MIN_TTL_SECONDS ||
        rawTtl > WAITLIST_MAX_TTL_SECONDS
      ) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "ttlSeconds debe estar entre 60 y 1800 segundos (máx. 30 minutos).",
          false,
        );
      }

      if (inFlightNotifyEventIds.has(eventId)) {
        return waitlistResaleError(
          c,
          409,
          "WAITLIST_NOTIFY_IN_PROGRESS",
          "Ya hay un lote de notificaciones FIFO en curso para este evento.",
          true,
        );
      }

      inFlightNotifyEventIds.add(eventId);
      const selectedEntries: StoredWaitlistEntry[] = [];
      try {
        const nowMs = nowFn();
        const ttlMs = rawTtl * 1_000;
        const notifiedAtIso = new Date(nowMs).toISOString();
        const claimExpiresAtMs = nowMs + ttlMs;
        const claimExpiresAtIso = new Date(claimExpiresAtMs).toISOString();

        store.expireNotifiedWaitlistEntries(eventId, nowMs);
        const candidates = store.selectNextWaitingEntries(eventId, releaseId, rawCount);

        if (candidates.length === 0) {
          return c.json(
            {
              eventId,
              organizationId: orgId,
              notifiedCount: 0,
              ttlSeconds: rawTtl,
              items: [],
            },
            200,
          );
        }

        const batchItems: WaitlistNotifyBatchItem[] = [];
        for (let idx = 0; idx < candidates.length; idx += 1) {
          const entry = candidates[idx];
          if (!entry) continue;
          const claimId = generateUuidV7(nowMs + idx);
          const rawClaimToken = `wlc1.${entry.entryId}.${randomBase64Url(32)}`;
          const claimTokenHash = await sha256Base64Url(
            `waitlist-claim:v1:${eventId}:${entry.entryId}:${rawClaimToken}`,
          );

          entry.status = "notified";
          entry.claimId = claimId;
          entry.claimTokenHash = claimTokenHash;
          entry.notifiedAtMs = nowMs;
          entry.claimExpiresAtMs = claimExpiresAtMs;
          selectedEntries.push(entry);

          const claimUrl = `https://eventos.now/e/${encodeURIComponent(event.slug)}/waitlist/claim?token=${encodeURIComponent(rawClaimToken)}`;
          batchItems.push({
            claimId,
            entryId: entry.entryId,
            eventId: entry.eventId,
            eventSlug: event.slug,
            eventTitle: event.title,
            releaseId: entry.releaseId,
            organizationId: event.organizationId,
            email: entry.emailNormalized,
            fullName: entry.fullName,
            qty: entry.qty,
            fifoPosition: idx + 1,
            sequence: entry.sequence,
            joinedAtMs: entry.joinedAtMs,
            claimToken: rawClaimToken,
            claimUrl,
            notifiedAtIso,
            claimExpiresAtIso,
          });
        }

        // Despachar a Cloudflare Queue (`WAITLIST_QUEUE`) si está enlazada y/o callback `onWaitlistBatchReady`
        // Fail-closed fuera de development/test si no hay ningún canal de entrega configurado (evita descartar claim links silenciosamente)
        const queueBinding: unknown = c.env ? Reflect.get(c.env, "WAITLIST_QUEUE") : undefined;
        const sendBatchFn: unknown =
          queueBinding && typeof queueBinding === "object"
            ? Reflect.get(queueBinding, "sendBatch")
            : undefined;
        const hasQueueBinding = typeof sendBatchFn === "function";
        const hasCallback = typeof options.onWaitlistBatchReady === "function";
        const dispatchEnvName = (
          readOptionalEnvValue(c.env, "ENVIRONMENT") ?? "production"
        ).toLowerCase();
        const isLocalDevDispatch =
          dispatchEnvName === "development" || dispatchEnvName === "test";

        if (!hasQueueBinding && !hasCallback && !isLocalDevDispatch) {
          throw new Error("WAITLIST_DISPATCH_UNCONFIGURED");
        }

        if (hasQueueBinding) {
          await (
            sendBatchFn as (
              messages: readonly { readonly body: WaitlistNotifyBatchItem }[],
            ) => Promise<void>
          ).call(
            queueBinding,
            batchItems.map((item) => ({ body: item })),
          );
        }
        if (options.onWaitlistBatchReady) {
          await options.onWaitlistBatchReady(batchItems);
        }

        recordAudit(
          c,
          {
            event: "waitlist.batch.notified",
            outcome: "allow",
            organizationId: orgId,
            eventId,
            actorUserId: user.id,
            entityType: "waitlist",
            entityId: eventId,
            metadata: {
              releaseId,
              notifiedCount: batchItems.length,
              ttlSeconds: rawTtl,
              entryIds: batchItems.map((item) => item.entryId),
            },
          },
          nowMs,
        );

        return c.json(
          {
            eventId,
            organizationId: orgId,
            notifiedCount: batchItems.length,
            ttlSeconds: rawTtl,
            items: batchItems.map((item) => ({
              claimId: item.claimId,
              entryId: item.entryId,
              releaseId: item.releaseId,
              qty: item.qty,
              fifoPosition: item.fifoPosition,
              sequence: item.sequence,
              notifiedAtIso: item.notifiedAtIso,
              claimExpiresAtIso: item.claimExpiresAtIso,
            })),
          },
          200,
        );
      } catch {
        // Revertir solo entradas aún en "notified" (jamás sobreescribir una entrada ya "claimed")
        for (const entry of selectedEntries) {
          if (entry.status === "notified") {
            entry.status = "waiting";
            entry.claimId = null;
            entry.claimTokenHash = null;
            entry.notifiedAtMs = null;
            entry.claimExpiresAtMs = null;
          }
        }
        recordAudit(
          c,
          {
            event: "waitlist.batch.dispatch_failed",
            outcome: "error",
            code: "WAITLIST_DISPATCH_UNAVAILABLE",
            organizationId: orgId,
            eventId,
            actorUserId: user.id,
            entityType: "waitlist",
            entityId: eventId,
            metadata: { revertedCount: selectedEntries.length },
          },
          nowFn(),
        );
        return waitlistResaleError(
          c,
          503,
          "WAITLIST_DISPATCH_UNAVAILABLE",
          "No se pudo encolar el lote de notificaciones FIFO; reintenta en unos segundos.",
          true,
        );
      } finally {
        inFlightNotifyEventIds.delete(eventId);
      }
    },
  );

  // ============================================================================
  // 2. TRANSFERENCIA 1-A-1 CON ROTACIÓN ED25519
  // ============================================================================

  // POST /api/v1/tickets/:ticketId/transfer
  router.post(
    "/tickets/:ticketId/transfer",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const ticketId = c.req.param("ticketId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(ticketId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "ticketId UUID inválido.", false);
      }

      const bodyResult = await readStrictJsonBody(c, TRANSFER_CREATE_BODY_KEYS);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;

      const recipientEmailNormalized = normalizeAndValidateEmail(body["recipientEmail"]);
      if (!recipientEmailNormalized) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "recipientEmail es obligatorio y debe ser un correo válido.",
          false,
        );
      }

      let recipientName = "Destinatario";
      const rawRecipientName = body["recipientName"];
      if (rawRecipientName !== undefined && rawRecipientName !== null) {
        const clean = normalizeCleanText(rawRecipientName, 120);
        if (!clean) {
          return waitlistResaleError(
            c,
            400,
            "VALIDATION_ERROR",
            "recipientName inválido (1..120 caracteres sin saltos de línea).",
            false,
          );
        }
        recipientName = clean;
      }

      let recipientPhoneE164: string | null = null;
      const rawPhone = body["recipientPhoneE164"];
      if (rawPhone !== undefined && rawPhone !== null && rawPhone !== "") {
        const cleanPhone = normalizeCleanText(rawPhone, 20);
        if (!cleanPhone || !E164_PHONE_RE.test(cleanPhone)) {
          return waitlistResaleError(
            c,
            400,
            "VALIDATION_ERROR",
            "recipientPhoneE164 debe cumplir formato E.164.",
            false,
          );
        }
        recipientPhoneE164 = cleanPhone;
      }

      const ticket = store.getTicketById(ticketId);
      if (!ticket) {
        return waitlistResaleError(c, 404, "TICKET_NOT_FOUND", "Boleto no encontrado.", false);
      }

      const nowMs = nowFn();
      if (ticket.ownerUserId !== user.id) {
        recordAudit(
          c,
          {
            event: "ticket.transfer.idor_denied",
            outcome: "deny",
            code: "TICKET_NOT_OWNED",
            organizationId: ticket.organizationId,
            eventId: ticket.eventId,
            actorUserId: user.id,
            entityType: "ticket",
            entityId: ticketId,
            metadata: { action: "initiate_transfer" },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "TICKET_NOT_OWNED",
          "No eres el titular de este boleto.",
          false,
        );
      }

      const ownerEmail = user.email ? normalizeEmail(user.email) : ticket.ownerEmailNormalized;
      if (ownerEmail === recipientEmailNormalized) {
        return waitlistResaleError(
          c,
          400,
          "SELF_TRANSFER_FORBIDDEN",
          "No puedes transferir un boleto a tu propio correo electrónico.",
          false,
        );
      }

      const event = store.getEvent(ticket.eventId);
      if (!event) {
        return waitlistResaleError(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
      }
      if (!event.allowTransfer || !ticket.allowTransfer) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_TRANSFER_DISABLED",
          "Este tipo de boleto no permite transferencias.",
          false,
        );
      }

      if (inFlightTicketIds.has(ticketId)) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_OPERATION_IN_PROGRESS",
          "Ya hay una operación en curso sobre este boleto.",
          true,
        );
      }

      inFlightTicketIds.add(ticketId);
      try {
        reconcileExpiredTransferForTicket(ticket, nowMs);
        if (ticket.status !== "valid") {
          return waitlistResaleError(
            c,
            409,
            "TICKET_NOT_TRANSFERABLE",
            `El boleto no se puede transferir en estado "${ticket.status}".`,
            false,
            { current_status: ticket.status },
          );
        }

        const transferId = generateUuidV7(nowMs);
        const rawAcceptToken = `trf1.${transferId}.${randomBase64Url(32)}`;
        const acceptTokenHash = await sha256Base64Url(
          `ticket-transfer:v1:${transferId}:${ticketId}:${recipientEmailNormalized}:${rawAcceptToken}`,
        );

        const expiresAtMs = nowMs + TRANSFER_INVITE_TTL_MS;
        const transfer: StoredTicketTransfer = {
          transferId,
          ticketId,
          eventId: ticket.eventId,
          organizationId: ticket.organizationId,
          senderUserId: user.id,
          recipientEmailNormalized,
          recipientName,
          recipientPhoneE164,
          acceptTokenHash,
          status: "pending",
          createdAtMs: nowMs,
          expiresAtMs,
          acceptedAtMs: null,
          acceptedByUserId: null,
          cancelledAtMs: null,
          newTicketId: null,
        };

        store.saveTransfer(transfer);
        ticket.status = "transfer_pending";
        ticket.activeTransferId = transferId;
        ticket.updatedAtMs = nowMs;

        recordAudit(
          c,
          {
            event: "ticket.transfer.initiated",
            outcome: "allow",
            organizationId: ticket.organizationId,
            eventId: ticket.eventId,
            actorUserId: user.id,
            entityType: "transfer",
            entityId: transferId,
            metadata: {
              ticketId,
              expiresAtIso: new Date(expiresAtMs).toISOString(),
            },
          },
          nowMs,
        );

        return c.json(
          {
            transferId,
            ticketId,
            eventId: ticket.eventId,
            status: transfer.status,
            ticketStatus: ticket.status,
            acceptToken: rawAcceptToken,
            expiresAtIso: new Date(expiresAtMs).toISOString(),
          },
          201,
        );
      } finally {
        inFlightTicketIds.delete(ticketId);
      }
    },
  );

  // POST /api/v1/tickets/transfers/:transferId/accept
  router.post(
    "/tickets/transfers/:transferId/accept",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const transferId = c.req.param("transferId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(transferId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "transferId UUID inválido.", false);
      }
      if (!user.email || !user.emailVerified || user.isShadowGuest) {
        return waitlistResaleError(
          c,
          403,
          "EMAIL_VERIFICATION_REQUIRED",
          "Se requiere un correo verificado para aceptar la transferencia.",
          false,
        );
      }

      const bodyResult = await readStrictJsonBody(c, TRANSFER_ACCEPT_BODY_KEYS);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;

      const rawAcceptToken = normalizeCleanText(body["acceptToken"], 256);
      if (!rawAcceptToken) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "acceptToken es obligatorio.",
          false,
        );
      }

      let holderName = user.fullName;
      const rawHolderName = body["holderName"];
      if (rawHolderName !== undefined && rawHolderName !== null) {
        const clean = normalizeCleanText(rawHolderName, 120);
        if (!clean) {
          return waitlistResaleError(c, 400, "VALIDATION_ERROR", "holderName inválido.", false);
        }
        holderName = clean;
      }

      const transfer = store.getTransferById(transferId);
      const callerEmailNormalized = normalizeEmail(user.email);
      const parsedToken = parsePrefixedToken(rawAcceptToken, "trf1");

      // Comparación en tiempo constante siempre ejecutada (anti-timing)
      const providedHash = await sha256Base64Url(
        `ticket-transfer:v1:${transferId}:${transfer?.ticketId ?? DUMMY_UUID}:${callerEmailNormalized}:${rawAcceptToken}`,
      );
      const tokenMatches = await timingSafeEqualString(
        providedHash,
        transfer?.acceptTokenHash ?? DUMMY_SHA256_B64URL,
      );

      const nowMs = nowFn();
      if (!transfer) {
        return waitlistResaleError(
          c,
          404,
          "TRANSFER_NOT_FOUND",
          "Invitación de transferencia no encontrada.",
          false,
        );
      }

      if (transfer.senderUserId === user.id) {
        return waitlistResaleError(
          c,
          400,
          "SELF_TRANSFER_FORBIDDEN",
          "El remitente no puede aceptar su propia invitación de transferencia.",
          false,
        );
      }

      if (transfer.recipientEmailNormalized !== callerEmailNormalized) {
        recordAudit(
          c,
          {
            event: "ticket.transfer.recipient_mismatch",
            outcome: "deny",
            code: "TRANSFER_RECIPIENT_MISMATCH",
            organizationId: transfer.organizationId,
            eventId: transfer.eventId,
            actorUserId: user.id,
            entityType: "transfer",
            entityId: transferId,
            metadata: { ticketId: transfer.ticketId },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "TRANSFER_RECIPIENT_MISMATCH",
          "Esta transferencia está dirigida a otro correo electrónico verificado.",
          false,
        );
      }

      if (!parsedToken || parsedToken.entityId !== transferId || !tokenMatches) {
        recordAudit(
          c,
          {
            event: "ticket.transfer.invalid_token",
            outcome: "deny",
            code: "TRANSFER_TOKEN_INVALID",
            organizationId: transfer.organizationId,
            eventId: transfer.eventId,
            actorUserId: user.id,
            entityType: "transfer",
            entityId: transferId,
            metadata: { ticketId: transfer.ticketId },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "TRANSFER_TOKEN_INVALID",
          "El token de aceptación de transferencia es inválido.",
          false,
        );
      }

      if (inFlightTicketIds.has(transfer.ticketId)) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_OPERATION_IN_PROGRESS",
          "La transferencia ya está siendo procesada.",
          true,
        );
      }

      inFlightTicketIds.add(transfer.ticketId);
      try {
        // Verificación síncrona de estado tras adquirir candado
        if (transfer.status === "accepted") {
          return waitlistResaleError(
            c,
            409,
            "TRANSFER_ALREADY_ACCEPTED",
            "Esta transferencia ya fue aceptada.",
            false,
          );
        }
        if (transfer.status === "cancelled") {
          return waitlistResaleError(
            c,
            409,
            "TRANSFER_CANCELLED",
            "Esta transferencia fue cancelada por el remitente.",
            false,
          );
        }
        if (transfer.status === "expired" || nowMs >= transfer.expiresAtMs) {
          transfer.status = "expired";
          const expiredTicket = store.getTicketById(transfer.ticketId);
          if (
            expiredTicket &&
            expiredTicket.status === "transfer_pending" &&
            expiredTicket.activeTransferId === transferId
          ) {
            expiredTicket.status = "valid";
            expiredTicket.activeTransferId = null;
            expiredTicket.updatedAtMs = nowMs;
          }
          return waitlistResaleError(
            c,
            410,
            "TRANSFER_EXPIRED",
            "La invitación de transferencia expiró (TTL 24h).",
            false,
          );
        }

        const oldTicket = store.getTicketById(transfer.ticketId);
        if (
          !oldTicket ||
          oldTicket.status !== "transfer_pending" ||
          oldTicket.activeTransferId !== transferId
        ) {
          return waitlistResaleError(
            c,
            409,
            "TICKET_STATE_INVALID",
            "El boleto ya no está disponible para completar esta transferencia.",
            false,
          );
        }

        const signingKey = await resolveSigningKeyForEvent(oldTicket.eventId, c.env);
        if (!signingKey) {
          return waitlistResaleError(
            c,
            503,
            "SIGNING_KEY_UNAVAILABLE",
            "Llave de firma Ed25519 del evento no disponible.",
            true,
          );
        }

        const newTicketId = generateUuidV7(nowMs);
        const freshNonceBytes = generateDistinctQrNonceBytes(
          store,
          oldTicket.eventId,
          oldTicket.qrNonceB64Url,
        );
        const signedQr = await signTicketQr({
          ticketId: newTicketId,
          eventId: oldTicket.eventId,
          keyVersion: signingKey.keyVersion,
          privateKey: signingKey.privateKey,
          nonceBytes: freshNonceBytes,
        });

        // Commit síncrono atómico: revocar QR anterior + emitir nuevo boleto Ed25519
        const revokedAtIso = new Date(nowMs).toISOString();
        oldTicket.status = "transferred";
        oldTicket.activeTransferId = null;
        oldTicket.updatedAtMs = nowMs;

        store.recordRevokedNonce({
          eventId: oldTicket.eventId,
          qrNonceB64Url: oldTicket.qrNonceB64Url,
          oldTicketId: oldTicket.ticketId,
          replacedByTicketId: newTicketId,
          reason: "transfer",
          revokedAtMs: nowMs,
          revokedAtIso,
        });

        store.seedTicket({
          ticketId: newTicketId,
          parentTicketId: oldTicket.ticketId,
          orderId: oldTicket.orderId,
          eventId: oldTicket.eventId,
          organizationId: oldTicket.organizationId,
          ownerUserId: user.id,
          ownerEmail: callerEmailNormalized,
          holderName,
          ticketTypeKind: oldTicket.ticketTypeKind,
          tierName: oldTicket.tierName,
          seatLabel: oldTicket.seatLabel,
          faceValueCents: oldTicket.faceValueCents,
          maxResaleCents: oldTicket.maxResaleCents,
          allowTransfer: oldTicket.allowTransfer,
          allowResale: oldTicket.allowResale,
          keyVersion: signingKey.keyVersion,
          qrNonceB64Url: signedQr.nonceB64Url,
          qrPayload: signedQr.payload,
          status: "valid",
          createdAtMs: nowMs,
        });

        transfer.status = "accepted";
        transfer.acceptedAtMs = nowMs;
        transfer.acceptedByUserId = user.id;
        transfer.newTicketId = newTicketId;

        await options.onTicketNonceRevoked?.({
          orderId: oldTicket.orderId,
          eventId: oldTicket.eventId,
          organizationId: oldTicket.organizationId,
          oldTicketId: oldTicket.ticketId,
          newTicketId,
          oldQrNonceB64Url: oldTicket.qrNonceB64Url,
          newQrNonceB64Url: signedQr.nonceB64Url,
          newQrPayload: signedQr.payload,
          newOwnerUserId: user.id,
          newOwnerEmailNormalized: callerEmailNormalized,
          newHolderName: holderName,
          ticketTypeKind: oldTicket.ticketTypeKind,
          tierName: oldTicket.tierName,
          seatLabel: oldTicket.seatLabel,
          reason: "transfer",
          walletRevokeReason: "transfer",
          revokedAtMs: nowMs,
          revokedAtIso,
        });

        recordAudit(
          c,
          {
            event: "ticket.transfer.accepted_and_rotated",
            outcome: "allow",
            organizationId: oldTicket.organizationId,
            eventId: oldTicket.eventId,
            actorUserId: user.id,
            entityType: "transfer",
            entityId: transferId,
            metadata: {
              oldTicketId: oldTicket.ticketId,
              newTicketId,
              keyVersion: signingKey.keyVersion,
              oldQrNonceRevoked: true,
            },
          },
          nowMs,
        );

        return c.json(
          {
            transferId,
            status: "accepted" as const,
            oldTicketId: oldTicket.ticketId,
            newTicketId,
            eventId: oldTicket.eventId,
            ownerUserId: user.id,
            holderName,
            keyVersion: signingKey.keyVersion,
            qrNonce: signedQr.nonceB64Url,
            qrPayload: signedQr.payload,
            oldQrNonceRevoked: true as const,
            acceptedAtIso: revokedAtIso,
          },
          200,
        );
      } finally {
        inFlightTicketIds.delete(transfer.ticketId);
      }
    },
  );

  // DELETE /api/v1/tickets/:ticketId/transfer
  router.delete(
    "/tickets/:ticketId/transfer",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const ticketId = c.req.param("ticketId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(ticketId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "ticketId UUID inválido.", false);
      }

      const ticket = store.getTicketById(ticketId);
      if (!ticket) {
        return waitlistResaleError(c, 404, "TICKET_NOT_FOUND", "Boleto no encontrado.", false);
      }

      const nowMs = nowFn();
      if (ticket.ownerUserId !== user.id) {
        recordAudit(
          c,
          {
            event: "ticket.transfer.cancel_idor_denied",
            outcome: "deny",
            code: "TICKET_NOT_OWNED",
            organizationId: ticket.organizationId,
            eventId: ticket.eventId,
            actorUserId: user.id,
            entityType: "ticket",
            entityId: ticketId,
            metadata: { action: "cancel_transfer" },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "TICKET_NOT_OWNED",
          "No eres el remitente dueño de este boleto.",
          false,
        );
      }

      if (inFlightTicketIds.has(ticketId)) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_OPERATION_IN_PROGRESS",
          "Hay una operación en curso sobre este boleto.",
          true,
        );
      }

      reconcileExpiredTransferForTicket(ticket, nowMs);
      if (ticket.status !== "transfer_pending" || !ticket.activeTransferId) {
        return waitlistResaleError(
          c,
          409,
          "TRANSFER_NOT_PENDING",
          "El boleto no tiene una transferencia pendiente cancelable.",
          false,
        );
      }

      const transfer = store.getTransferById(ticket.activeTransferId);
      if (!transfer || transfer.status !== "pending") {
        return waitlistResaleError(
          c,
          409,
          "TRANSFER_NOT_PENDING",
          "La transferencia ya no está pendiente.",
          false,
        );
      }
      if (transfer.senderUserId !== user.id) {
        return waitlistResaleError(
          c,
          403,
          "TICKET_NOT_OWNED",
          "Solo el remitente original puede cancelar esta transferencia.",
          false,
        );
      }

      transfer.status = "cancelled";
      transfer.cancelledAtMs = nowMs;
      ticket.status = "valid";
      ticket.activeTransferId = null;
      ticket.updatedAtMs = nowMs;

      const cancelledAtIso = new Date(nowMs).toISOString();
      recordAudit(
        c,
        {
          event: "ticket.transfer.cancelled",
          outcome: "allow",
          organizationId: ticket.organizationId,
          eventId: ticket.eventId,
          actorUserId: user.id,
          entityType: "transfer",
          entityId: transfer.transferId,
          metadata: { ticketId },
        },
        nowMs,
      );

      return c.json(
        {
          cancelled: true,
          transferId: transfer.transferId,
          ticketId,
          ticketStatus: ticket.status,
          cancelledAtIso,
        },
        200,
      );
    },
  );

  // ============================================================================
  // 3. REVENTA OFICIAL CON FACE-VALUE CAP
  // ============================================================================

  // POST /api/v1/tickets/:ticketId/resale
  router.post(
    "/tickets/:ticketId/resale",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const ticketId = c.req.param("ticketId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(ticketId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "ticketId UUID inválido.", false);
      }

      const bodyResult = await readStrictJsonBody(c, RESALE_CREATE_BODY_KEYS);
      if (!bodyResult.ok) return bodyResult.response;
      const rawAskingPrice = bodyResult.data["askingPriceCents"];

      // Validación estricta de centavos enteros (cero floats, cero strings, cero NaN/Infinity)
      if (typeof rawAskingPrice !== "number" || !Number.isSafeInteger(rawAskingPrice)) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "askingPriceCents debe ser un entero seguro en centavos (sin decimales).",
          false,
        );
      }
      if (rawAskingPrice <= 0) {
        return waitlistResaleError(
          c,
          422,
          "INVALID_RESALE_PRICE",
          "askingPriceCents debe ser mayor a 0 centavos.",
          false,
        );
      }
      const askingPriceCents = cents(rawAskingPrice);

      const ticket = store.getTicketById(ticketId);
      if (!ticket) {
        return waitlistResaleError(c, 404, "TICKET_NOT_FOUND", "Boleto no encontrado.", false);
      }

      const nowMs = nowFn();
      if (ticket.ownerUserId !== user.id) {
        recordAudit(
          c,
          {
            event: "resale.create.idor_denied",
            outcome: "deny",
            code: "TICKET_NOT_OWNED",
            organizationId: ticket.organizationId,
            eventId: ticket.eventId,
            actorUserId: user.id,
            entityType: "ticket",
            entityId: ticketId,
            metadata: { action: "create_resale" },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "TICKET_NOT_OWNED",
          "No eres el titular de este boleto.",
          false,
        );
      }

      const event = store.getEvent(ticket.eventId);
      if (!event) {
        return waitlistResaleError(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
      }
      if (!event.allowResale || !ticket.allowResale) {
        return waitlistResaleError(
          c,
          403,
          "RESALE_DISABLED",
          "La reventa oficial no está habilitada para este boleto.",
          false,
        );
      }
      if (ticket.faceValueCents <= 0n) {
        return waitlistResaleError(
          c,
          422,
          "RESALE_FREE_TICKET_FORBIDDEN",
          "Los boletos gratuitos o cortesías no pueden publicarse en reventa.",
          false,
        );
      }

      if (inFlightTicketIds.has(ticketId)) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_OPERATION_IN_PROGRESS",
          "Ya hay una operación en curso sobre este boleto.",
          true,
        );
      }

      reconcileExpiredTransferForTicket(ticket, nowMs);
      if (ticket.status !== "valid") {
        return waitlistResaleError(
          c,
          409,
          "TICKET_NOT_RESELLABLE",
          `El boleto no puede publicarse en reventa en estado "${ticket.status}".`,
          false,
          { current_status: ticket.status },
        );
      }

      // INVARIANTE FINANCIERO INVIOLABLE (BIGINT Cents): askingPriceCents <= maxAllowedCents <= faceValueCents
      const maxAllowedCents = computeResaleMaxAllowedCents(event, ticket);
      if (askingPriceCents > maxAllowedCents) {
        recordAudit(
          c,
          {
            event: "resale.create.face_value_cap_exceeded",
            outcome: "deny",
            code: "RESALE_FACE_VALUE_CAP_EXCEEDED",
            organizationId: ticket.organizationId,
            eventId: ticket.eventId,
            actorUserId: user.id,
            entityType: "ticket",
            entityId: ticketId,
            metadata: {
              askingPriceCents: toSafeNumber(askingPriceCents),
              maxAllowedCents: toSafeNumber(maxAllowedCents),
              faceValueCents: toSafeNumber(ticket.faceValueCents),
            },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          422,
          "RESALE_FACE_VALUE_CAP_EXCEEDED",
          "El precio de reventa excede el tope máximo permitido (face-value cap).",
          false,
          {
            asking_price_cents: toSafeNumber(askingPriceCents),
            max_allowed_cents: toSafeNumber(maxAllowedCents),
            face_value_cents: toSafeNumber(ticket.faceValueCents),
          },
        );
      }

      const listingId = generateUuidV7(nowMs);
      const listing = store.createResaleListing({
        listingId,
        ticket,
        askingPriceCents,
        maxAllowedCents,
        nowMs,
      });
      ticket.status = "listed_for_resale";
      ticket.activeResaleListingId = listingId;
      ticket.updatedAtMs = nowMs;

      recordAudit(
        c,
        {
          event: "resale.listing.created",
          outcome: "allow",
          organizationId: ticket.organizationId,
          eventId: ticket.eventId,
          actorUserId: user.id,
          entityType: "resale",
          entityId: listingId,
          metadata: {
            ticketId,
            askingPriceCents: toSafeNumber(listing.askingPriceCents),
            maxAllowedCents: toSafeNumber(listing.maxAllowedCents),
            faceValueCents: toSafeNumber(listing.faceValueCents),
          },
        },
        nowMs,
      );

      return c.json(
        {
          listingId: listing.listingId,
          ticketId: listing.ticketId,
          eventId: listing.eventId,
          tierName: listing.tierName,
          seatLabel: listing.seatLabel,
          faceValueCents: toSafeNumber(listing.faceValueCents),
          askingPriceCents: toSafeNumber(listing.askingPriceCents),
          maxAllowedCents: toSafeNumber(listing.maxAllowedCents),
          currency: "MXN" as const,
          status: listing.status,
          createdAtIso: new Date(listing.createdAtMs).toISOString(),
        },
        201,
      );
    },
  );

  // GET /api/v1/events/:eventId/resale (pública, sin PII del vendedor)
  router.get("/events/:eventId/resale", (c) => {
    const eventId = c.req.param("eventId");
    if (!isValidUuid(eventId)) {
      return waitlistResaleError(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
    }

    const event = store.getEvent(eventId);
    if (!event) {
      return waitlistResaleError(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const active = store.listActiveResaleListings(eventId, nowFn());
    const listings: readonly PublicResaleListingDto[] = active.map((item) => ({
      listingId: item.listingId,
      tierName: item.tierName,
      seatLabel: item.seatLabel,
      faceValueCents: toSafeNumber(item.faceValueCents),
      askingPriceCents: toSafeNumber(item.askingPriceCents),
      status: "active",
    }));

    c.header("Cache-Control", "public, max-age=5, stale-while-revalidate=10");
    c.header("X-Content-Type-Options", "nosniff");
    return c.json(
      {
        eventId,
        currency: "MXN" as const,
        listings,
      },
      200,
    );
  });

  const recordDirectAudit = (
    input: Omit<WaitlistResaleAuditLogRecord, "id" | "requestId" | "timestamp">,
    nowMs: number,
    requestId?: string,
  ): WaitlistResaleAuditLogRecord => {
    const full: WaitlistResaleAuditLogRecord = {
      id: generateUuidV7(nowMs),
      requestId: requestId ?? generateUuidV7(nowMs),
      timestamp: new Date(nowMs).toISOString(),
      ...input,
    };
    store.appendAuditLog(full);
    emitSafeWaitlistResaleLog(full);
    return full;
  };

  // AUD1-01 / AUD2-01: Controlador Fase 2 de Reventa Oficial (liquidación EXCLUSIVAMENTE tras webhook de pago verificado)
  const inFlightResaleSettlements = new Set<string>();
  const controller: WaitlistResaleController = {
    async completeResalePurchaseFromWebhook(input) {
      const paidAtMs = input.paidAtMs ?? nowFn();
      const pendingOrder = store.getPendingResaleOrderById(input.resaleOrderId);
      if (!pendingOrder) {
        return {
          ok: false,
          status: 404,
          code: "RESALE_ORDER_NOT_FOUND",
          message: "Orden de reventa no encontrada.",
          retryable: false,
        };
      }

      if (pendingOrder.status === "paid" && pendingOrder.newTicketId) {
        const existingNewTicket = store.getTicketById(pendingOrder.newTicketId);
        if (existingNewTicket) {
          return {
            ok: true,
            idempotentReplay: true,
            resaleOrderId: pendingOrder.resaleOrderId,
            listingId: pendingOrder.listingId,
            status: "sold",
            oldTicketId: pendingOrder.ticketId,
            newTicketId: existingNewTicket.ticketId,
            eventId: pendingOrder.eventId,
            buyerUserId: pendingOrder.buyerUserId,
            holderName: existingNewTicket.holderName,
            askingPriceCents: toSafeNumber(pendingOrder.askingPriceCents),
            faceValueCents: toSafeNumber(pendingOrder.faceValueCents),
            currency: "MXN",
            keyVersion: existingNewTicket.keyVersion,
            qrNonce: existingNewTicket.qrNonceB64Url,
            qrPayload: existingNewTicket.qrPayload,
            oldQrNonceRevoked: true,
            purchasedAtIso: new Date(pendingOrder.completedAtMs ?? paidAtMs).toISOString(),
          };
        }
      }

      if (inFlightResaleSettlements.has(input.resaleOrderId)) {
        return {
          ok: false,
          status: 409,
          code: "RESALE_SETTLEMENT_IN_PROGRESS",
          message: "Liquidación de reventa en curso.",
          retryable: true,
        };
      }

      const listing = store.getResaleListingById(pendingOrder.listingId);
      const oldTicket = store.getTicketById(pendingOrder.ticketId);
      if (
        pendingOrder.status !== "pending_payment" ||
        !listing ||
        listing.status !== "reserved" ||
        listing.pendingResaleOrderId !== pendingOrder.resaleOrderId ||
        !oldTicket ||
        oldTicket.status !== "listed_for_resale" ||
        oldTicket.activeResaleListingId !== listing.listingId
      ) {
        return {
          ok: false,
          status: 409,
          code: "RESALE_STATE_INVALID",
          message: "La reserva de reventa expiró, fue cancelada o el boleto ya no está elegible.",
          retryable: false,
        };
      }

      if (
        input.currency !== undefined &&
        input.currency.toUpperCase() !== "MXN"
      ) {
        return {
          ok: false,
          status: 422,
          code: "AMOUNT_MISMATCH",
          message: "La moneda del pago de reventa no coincide con MXN.",
          retryable: false,
        };
      }

      if (
        input.receivedAmountCents !== undefined &&
        input.receivedAmountCents !== pendingOrder.askingPriceCents
      ) {
        return {
          ok: false,
          status: 422,
          code: "AMOUNT_MISMATCH",
          message: "El monto pagado en webhook no coincide con el askingPriceCents de la reventa.",
          retryable: false,
        };
      }

      // Defensa en profundidad: re-verificar Face-Value Cap inviolable antes de rotar/emitir QR
      if (
        pendingOrder.askingPriceCents <= 0n ||
        pendingOrder.askingPriceCents > listing.maxAllowedCents ||
        listing.maxAllowedCents > oldTicket.faceValueCents
      ) {
        return {
          ok: false,
          status: 422,
          code: "RESALE_FACE_VALUE_CAP_EXCEEDED",
          message: "El precio de reventa excede el tope Face-Value Cap autorizado.",
          retryable: false,
        };
      }

      inFlightResaleSettlements.add(input.resaleOrderId);
      inFlightListingIds.add(listing.listingId);
      inFlightTicketIds.add(oldTicket.ticketId);
      try {
        const signingKey = await resolveSigningKeyForEvent(listing.eventId, input.env);
        if (!signingKey) {
          return {
            ok: false,
            status: 503,
            code: "SIGNING_KEY_UNAVAILABLE",
            message: "Llave de firma Ed25519 del evento no disponible.",
            retryable: true,
          };
        }

        const newTicketId = generateUuidV7(paidAtMs + 1);
        const freshNonceBytes = generateDistinctQrNonceBytes(
          store,
          oldTicket.eventId,
          oldTicket.qrNonceB64Url,
        );
        const signedQr = await signTicketQr({
          ticketId: newTicketId,
          eventId: oldTicket.eventId,
          keyVersion: signingKey.keyVersion,
          privateKey: signingKey.privateKey,
          nonceBytes: freshNonceBytes,
        });

        // Commit síncrono atómico tras pago verificado: revocar QR vendedor + emitir nuevo boleto Ed25519
        const purchasedAtIso = new Date(paidAtMs).toISOString();
        oldTicket.status = "revoked";
        oldTicket.activeResaleListingId = null;
        oldTicket.updatedAtMs = paidAtMs;

        store.recordRevokedNonce({
          eventId: oldTicket.eventId,
          qrNonceB64Url: oldTicket.qrNonceB64Url,
          oldTicketId: oldTicket.ticketId,
          replacedByTicketId: newTicketId,
          reason: "resale",
          revokedAtMs: paidAtMs,
          revokedAtIso: purchasedAtIso,
        });

        // Preservar `faceValueCents` original en el boleto hijo para que futuras reventas jamás superen el face-value original
        store.seedTicket({
          ticketId: newTicketId,
          parentTicketId: oldTicket.ticketId,
          orderId: oldTicket.orderId,
          eventId: oldTicket.eventId,
          organizationId: oldTicket.organizationId,
          ownerUserId: pendingOrder.buyerUserId,
          ownerEmail: pendingOrder.buyerEmailNormalized,
          holderName: pendingOrder.buyerName,
          ticketTypeKind: oldTicket.ticketTypeKind,
          tierName: oldTicket.tierName,
          seatLabel: oldTicket.seatLabel,
          faceValueCents: oldTicket.faceValueCents,
          maxResaleCents: oldTicket.maxResaleCents,
          allowTransfer: oldTicket.allowTransfer,
          allowResale: oldTicket.allowResale,
          keyVersion: signingKey.keyVersion,
          qrNonceB64Url: signedQr.nonceB64Url,
          qrPayload: signedQr.payload,
          status: "valid",
          createdAtMs: paidAtMs,
        });

        listing.status = "sold";
        listing.buyerUserId = pendingOrder.buyerUserId;
        listing.buyerOrderId = pendingOrder.resaleOrderId;
        listing.newTicketId = newTicketId;
        listing.soldAtMs = paidAtMs;
        listing.reservedUntilMs = null;
        listing.updatedAtMs = paidAtMs;

        pendingOrder.status = "paid";
        pendingOrder.newTicketId = newTicketId;
        pendingOrder.completedAtMs = paidAtMs;
        pendingOrder.updatedAtMs = paidAtMs;

        await options.onTicketNonceRevoked?.({
          orderId: oldTicket.orderId,
          eventId: oldTicket.eventId,
          organizationId: oldTicket.organizationId,
          oldTicketId: oldTicket.ticketId,
          newTicketId,
          oldQrNonceB64Url: oldTicket.qrNonceB64Url,
          newQrNonceB64Url: signedQr.nonceB64Url,
          newQrPayload: signedQr.payload,
          newOwnerUserId: pendingOrder.buyerUserId,
          newOwnerEmailNormalized: pendingOrder.buyerEmailNormalized,
          newHolderName: pendingOrder.buyerName,
          ticketTypeKind: oldTicket.ticketTypeKind,
          tierName: oldTicket.tierName,
          seatLabel: oldTicket.seatLabel,
          reason: "resale",
          walletRevokeReason: "transfer",
          revokedAtMs: paidAtMs,
          revokedAtIso: purchasedAtIso,
        });

        recordDirectAudit(
          {
            event: "resale.listing.purchased_and_rotated",
            outcome: "allow",
            organizationId: oldTicket.organizationId,
            eventId: oldTicket.eventId,
            actorUserId: pendingOrder.buyerUserId,
            entityType: "resale",
            entityId: listing.listingId,
            metadata: {
              resaleOrderId: pendingOrder.resaleOrderId,
              oldTicketId: oldTicket.ticketId,
              newTicketId,
              askingPriceCents: toSafeNumber(listing.askingPriceCents),
              faceValueCents: toSafeNumber(listing.faceValueCents),
              keyVersion: signingKey.keyVersion,
              oldQrNonceRevoked: true,
            },
          },
          paidAtMs,
          input.requestId,
        );

        return {
          ok: true,
          idempotentReplay: false,
          resaleOrderId: pendingOrder.resaleOrderId,
          listingId: listing.listingId,
          status: "sold",
          oldTicketId: oldTicket.ticketId,
          newTicketId,
          eventId: oldTicket.eventId,
          buyerUserId: pendingOrder.buyerUserId,
          holderName: pendingOrder.buyerName,
          askingPriceCents: toSafeNumber(listing.askingPriceCents),
          faceValueCents: toSafeNumber(listing.faceValueCents),
          currency: "MXN",
          keyVersion: signingKey.keyVersion,
          qrNonce: signedQr.nonceB64Url,
          qrPayload: signedQr.payload,
          oldQrNonceRevoked: true,
          purchasedAtIso,
        };
      } finally {
        inFlightResaleSettlements.delete(input.resaleOrderId);
        inFlightListingIds.delete(listing.listingId);
        inFlightTicketIds.delete(oldTicket.ticketId);
      }
    },

    releaseResaleReservation(input) {
      const nowMs = input.nowMs ?? nowFn();
      const pendingOrder = store.getPendingResaleOrderById(input.resaleOrderId);
      if (!pendingOrder || pendingOrder.status !== "pending_payment") {
        return { released: false };
      }
      pendingOrder.status = input.reason === "expired" ? "expired" : "released";
      pendingOrder.updatedAtMs = nowMs;

      const listing = store.getResaleListingById(pendingOrder.listingId);
      if (
        listing &&
        listing.status === "reserved" &&
        listing.pendingResaleOrderId === pendingOrder.resaleOrderId
      ) {
        listing.status = "active";
        listing.reservedUntilMs = null;
        listing.pendingResaleOrderId = null;
        listing.reservedBuyerUserId = null;
        listing.reservedBuyerEmailNormalized = null;
        listing.reservedBuyerName = null;
        listing.updatedAtMs = nowMs;
      }

      // Purgar caché de idempotencia asociada a esa reserva liberada
      for (const [key, entry] of completedPurchases.entries()) {
        if (entry.response.resaleOrderId === pendingOrder.resaleOrderId) {
          completedPurchases.delete(key);
        }
      }

      recordDirectAudit(
        {
          event: "resale.listing.reservation_released",
          outcome: "allow",
          organizationId: pendingOrder.organizationId,
          eventId: pendingOrder.eventId,
          actorUserId: pendingOrder.buyerUserId,
          entityType: "resale",
          entityId: pendingOrder.listingId,
          metadata: {
            resaleOrderId: pendingOrder.resaleOrderId,
            reason: input.reason ?? "payment_failed",
          },
        },
        nowMs,
        input.requestId,
      );

      return { released: true, listingId: pendingOrder.listingId };
    },
  };
  options.onControllerReady?.(controller);

  // POST /api/v1/resale/:listingId/purchase (Fase 1: Reserva atómica pendiente de pago, CERO QR ni revocación!)
  router.post(
    "/resale/:listingId/purchase",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const listingId = c.req.param("listingId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(listingId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "listingId UUID inválido.", false);
      }
      if (!user.email || !user.emailVerified || user.isShadowGuest) {
        return waitlistResaleError(
          c,
          403,
          "EMAIL_VERIFICATION_REQUIRED",
          "Se requiere un correo verificado para comprar en reventa oficial.",
          false,
        );
      }

      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
      if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "Cabecera Idempotency-Key obligatoria (8–128 caracteres alfanuméricos/_.:-).",
          false,
        );
      }

      const bodyResult = await readStrictJsonBody(c, RESALE_PURCHASE_BODY_KEYS, {
        allowEmpty: true,
      });
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.data;

      let buyerName = user.fullName;
      const rawBuyerName = body["buyerName"];
      if (rawBuyerName !== undefined && rawBuyerName !== null) {
        const clean = normalizeCleanText(rawBuyerName, 120);
        if (!clean) {
          return waitlistResaleError(c, 400, "VALIDATION_ERROR", "buyerName inválido.", false);
        }
        buyerName = clean;
      }

      let expectedAskingPriceCents: Cents | null = null;
      const rawExpectedPrice = body["expectedAskingPriceCents"];
      if (rawExpectedPrice !== undefined && rawExpectedPrice !== null) {
        if (
          typeof rawExpectedPrice !== "number" ||
          !Number.isSafeInteger(rawExpectedPrice) ||
          rawExpectedPrice <= 0
        ) {
          return waitlistResaleError(
            c,
            400,
            "VALIDATION_ERROR",
            "expectedAskingPriceCents debe ser un entero positivo en centavos.",
            false,
          );
        }
        expectedAskingPriceCents = cents(rawExpectedPrice);
      }

      const rawPaymentMethod = body["paymentMethod"] ?? "card";
      if (typeof rawPaymentMethod !== "string" || !RESALE_PAYMENT_METHODS.has(rawPaymentMethod)) {
        return waitlistResaleError(
          c,
          400,
          "VALIDATION_ERROR",
          "paymentMethod no soportado para compra de reventa.",
          false,
        );
      }

      // Calcular fingerprint ANTES de entrar a la sección crítica síncrona (anti-TOCTOU)
      const idemScopeKey = `resale-purchase:${user.id}:${listingId}:${idempotencyKey}`;
      const fingerprint = await sha256Base64Url(
        `${user.id}|${listingId}|${buyerName}|${expectedAskingPriceCents?.toString() ?? "*"}|${rawPaymentMethod}`,
      );

      // =========================================================================
      // SECCIÓN CRÍTICA SÍNCRONA ANTI-RACE (Fase 1: reservar listing 10m en pending_payment)
      // =========================================================================
      const nowMs = nowFn();
      store.releaseExpiredResaleReservations(nowMs, listingId);

      const completed = completedPurchases.get(idemScopeKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) {
          return waitlistResaleError(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key ya fue usada con parámetros distintos.",
            false,
          );
        }
        const pendingCheck = store.getPendingResaleOrderById(completed.response.resaleOrderId);
        if (pendingCheck && (pendingCheck.status === "pending_payment" || pendingCheck.status === "paid")) {
          return c.json({ ...completed.response, idempotentReplay: true }, 202);
        }
        completedPurchases.delete(idemScopeKey);
      }

      const existingInFlight = inFlightPurchases.get(idemScopeKey);
      if (existingInFlight) {
        if (existingInFlight.fingerprint !== fingerprint) {
          return waitlistResaleError(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key ya está en curso con parámetros distintos.",
            false,
          );
        }
        try {
          const shared = await existingInFlight.promise;
          return c.json({ ...shared, idempotentReplay: true }, 202);
        } catch {
          return waitlistResaleError(
            c,
            503,
            "RESALE_PURCHASE_FAILED",
            "La compra concurrente falló temporalmente; reintenta con la misma Idempotency-Key.",
            true,
          );
        }
      }

      const listing = store.getResaleListingById(listingId, nowMs);
      if (!listing) {
        return waitlistResaleError(
          c,
          404,
          "RESALE_LISTING_NOT_FOUND",
          "Publicación de reventa no encontrada.",
          false,
        );
      }

      if (listing.sellerUserId === user.id) {
        return waitlistResaleError(
          c,
          400,
          "SELF_PURCHASE_FORBIDDEN",
          "No puedes comprar tu propio boleto publicado en reventa.",
          false,
        );
      }

      if (
        listing.status !== "active" ||
        inFlightListingIds.has(listingId) ||
        inFlightTicketIds.has(listing.ticketId)
      ) {
        return waitlistResaleError(
          c,
          409,
          "RESALE_LISTING_NOT_AVAILABLE",
          "Este boleto en reventa ya fue apartado o adquirido por otro comprador.",
          false,
        );
      }

      if (expectedAskingPriceCents !== null && expectedAskingPriceCents !== listing.askingPriceCents) {
        return waitlistResaleError(
          c,
          422,
          "PRICE_MISMATCH",
          "El precio esperado no coincide con el precio publicado en reventa.",
          false,
          {
            expected_cents: toSafeNumber(expectedAskingPriceCents),
            asking_price_cents: toSafeNumber(listing.askingPriceCents),
          },
        );
      }

      const oldTicket = store.getTicketById(listing.ticketId);
      if (
        !oldTicket ||
        oldTicket.status !== "listed_for_resale" ||
        oldTicket.activeResaleListingId !== listingId
      ) {
        return waitlistResaleError(
          c,
          409,
          "TICKET_STATE_INVALID",
          "El boleto ya no está disponible para compra en reventa.",
          false,
        );
      }

      // Reserva atómica síncrona: active -> reserved (TTL 10m), SIN revocar QR ni firmar nuevo boleto todavía!
      const resaleOrderId = generateUuidV7(nowMs);
      const reservedUntilMs = nowMs + RESALE_RESERVATION_TTL_MS;
      const reservedUntilIso = new Date(reservedUntilMs).toISOString();
      const buyerEmailNormalized = normalizeEmail(user.email);

      listing.status = "reserved";
      listing.reservedUntilMs = reservedUntilMs;
      listing.pendingResaleOrderId = resaleOrderId;
      listing.reservedBuyerUserId = user.id;
      listing.reservedBuyerEmailNormalized = buyerEmailNormalized;
      listing.reservedBuyerName = buyerName;
      listing.updatedAtMs = nowMs;

      store.createPendingResaleOrder({
        resaleOrderId,
        listingId,
        ticketId: oldTicket.ticketId,
        eventId: oldTicket.eventId,
        organizationId: oldTicket.organizationId,
        sellerUserId: listing.sellerUserId,
        buyerUserId: user.id,
        buyerEmailNormalized,
        buyerName,
        askingPriceCents: listing.askingPriceCents,
        faceValueCents: listing.faceValueCents,
        paymentMethod: rawPaymentMethod,
        status: "pending_payment",
        reservedUntilMs,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        completedAtMs: null,
        newTicketId: null,
      });

      recordAudit(
        c,
        {
          event: "resale.listing.reserved_pending_payment",
          outcome: "allow",
          organizationId: oldTicket.organizationId,
          eventId: oldTicket.eventId,
          actorUserId: user.id,
          entityType: "resale",
          entityId: listingId,
          metadata: {
            resaleOrderId,
            ticketId: oldTicket.ticketId,
            askingPriceCents: toSafeNumber(listing.askingPriceCents),
            faceValueCents: toSafeNumber(listing.faceValueCents),
            paymentMethod: rawPaymentMethod,
            reservedUntilIso,
          },
        },
        nowMs,
      );

      const response: ResalePurchaseResponseDto = {
        status: "pending_payment",
        resaleOrderId,
        listingId,
        eventId: oldTicket.eventId,
        ticketId: oldTicket.ticketId,
        buyerUserId: user.id,
        holderName: buyerName,
        askingPriceCents: toSafeNumber(listing.askingPriceCents),
        faceValueCents: toSafeNumber(listing.faceValueCents),
        currency: "MXN",
        paymentMethod: rawPaymentMethod,
        reservedUntilIso,
        idempotentReplay: false,
      };

      setBoundedMapEntry(completedPurchases, MAX_COMPLETED_PURCHASES, idemScopeKey, {
        fingerprint,
        response,
      });
      return c.json(response, 202);
    },
  );

  // DELETE /api/v1/resale/:listingId
  router.delete(
    "/resale/:listingId",
    requireAuth(options.authService, { requireVerifiedEmail: true }),
    async (c) => {
      setPrivateNoStoreHeaders(c);
      const listingId = c.req.param("listingId");
      const user = c.get("authUser");
      if (!user) {
        return waitlistResaleError(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(listingId)) {
        return waitlistResaleError(c, 400, "VALIDATION_ERROR", "listingId UUID inválido.", false);
      }

      const nowMs = nowFn();
      const listing = store.getResaleListingById(listingId, nowMs);
      if (!listing) {
        return waitlistResaleError(
          c,
          404,
          "RESALE_LISTING_NOT_FOUND",
          "Publicación de reventa no encontrada.",
          false,
        );
      }

      if (listing.sellerUserId !== user.id) {
        recordAudit(
          c,
          {
            event: "resale.cancel.idor_denied",
            outcome: "deny",
            code: "RESALE_LISTING_NOT_OWNED",
            organizationId: listing.organizationId,
            eventId: listing.eventId,
            actorUserId: user.id,
            entityType: "resale",
            entityId: listingId,
            metadata: { ticketId: listing.ticketId },
          },
          nowMs,
        );
        return waitlistResaleError(
          c,
          403,
          "RESALE_LISTING_NOT_OWNED",
          "No puedes retirar una publicación de reventa que pertenece a otro usuario.",
          false,
        );
      }

      if (inFlightListingIds.has(listingId) || listing.status === "reserved") {
        return waitlistResaleError(
          c,
          409,
          "RESALE_PURCHASE_IN_PROGRESS",
          "La publicación está siendo comprada en este momento.",
          true,
        );
      }

      if (listing.status !== "active") {
        return waitlistResaleError(
          c,
          409,
          "RESALE_LISTING_NOT_CANCELLABLE",
          `La publicación no se puede retirar en estado "${listing.status}".`,
          false,
        );
      }

      listing.status = "cancelled";
      listing.cancelledAtMs = nowMs;
      listing.updatedAtMs = nowMs;

      const ticket = store.getTicketById(listing.ticketId);
      if (ticket && ticket.activeResaleListingId === listingId) {
        ticket.status = "valid";
        ticket.activeResaleListingId = null;
        ticket.updatedAtMs = nowMs;
      }

      const cancelledAtIso = new Date(nowMs).toISOString();
      recordAudit(
        c,
        {
          event: "resale.listing.cancelled",
          outcome: "allow",
          organizationId: listing.organizationId,
          eventId: listing.eventId,
          actorUserId: user.id,
          entityType: "resale",
          entityId: listingId,
          metadata: { ticketId: listing.ticketId },
        },
        nowMs,
      );

      return c.json(
        {
          cancelled: true,
          listingId,
          ticketId: listing.ticketId,
          ticketStatus: ticket?.status ?? "valid",
          cancelledAtIso,
        },
        200,
      );
    },
  );

  return router;
}
