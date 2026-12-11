/**
 * F1-012 (🔴 Tier Rojo) — API de Staff Offline-First: Autenticación por Código de Evento,
 * Manifiesto Delta y Sync Bidireccional Multi-Puerta (`/api/v1/staff/*`).
 *
 * Cumple RF-12, ADR-007, ADR-010 y api-contracts.md §1 / §2.6:
 * - `POST /api/v1/staff/auth/event-code`: valida código temporal por hash SHA-256 en tiempo constante,
 *   expiración estricta y rate-limit por `(IP, eventId)` -> `429 RATE_LIMITED`. Emite token HMAC-SHA256
 *   con scope `staff_door` estrictamente acotado a 1 evento + 1 `deviceId` (fail-closed en `production`).
 * - `GET /api/v1/staff/events/:eventId/manifest?cursor=...`: exige token `staff_door` + coincidencia
 *   exacta de `:eventId` (`403 STAFF_EVENT_SCOPE_MISMATCH`) y `X-Staff-Device-Id` (`403 STAFF_DEVICE_MISMATCH`);
 *   devuelve llaves públicas SPKI (jamás llaves privadas), boletos paginados/delta y `revokedNonces`
 *   con `Cache-Control: private, no-store`.
 * - `POST /api/v1/staff/events/:eventId/scans/sync`: acepta lotes `<= 500`, valida `scanId` UUID,
 *   garantiza idempotencia y aplica resolución determinista multi-puerta por orden total
 *   `(scannedAtMs, deviceId, scanId)`.
 * - Cero secretos, códigos de evento ni tokens en logs estructurados JSON.
 */

import {
  decodeBase64UrlStrict,
  deriveEventShortId,
  encodeBase64Url,
  generateUuidV7,
  importEd25519PublicKey,
  isValidUuid,
  parseTicketQrPayload,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
  utf8DecodeStrict,
  utf8Encode,
} from "../../auth/crypto";
import { extractClientIp } from "../../auth/session";
import {
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
} from "../../auth/types";

const MAX_SYNC_BATCH_SIZE = 500;
const DEFAULT_MANIFEST_LIMIT = 1_000;
const MAX_MANIFEST_LIMIT = 5_000;
const MIN_SECRET_BYTES = 32;
const DEFAULT_MAX_TOKEN_TTL_MS = 12 * 60 * 60 * 1_000; // 12h máx (acotado también por validUntilMs)
const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1_000; // 15 min
const DEFAULT_RATE_LIMIT_MAX_FAILED = 5;
const DEFAULT_RATE_LIMIT_MAX_TOTAL = 25;
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const MIN_VALID_SCAN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const MAX_PAST_OFFLINE_WINDOW_MS = 72 * 60 * 60 * 1_000; // 72h máx ventana offline realista
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1_000; // 5 min tolerancia NTP
const MAX_BEARER_TOKEN_LENGTH = 2_048;

const DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const EVENT_CODE_RE = /^[A-Z0-9-]{6,32}$/;
const CURSOR_RE = /^\d{1,12}$/;
const NONCE_B64URL_RE = /^[A-Za-z0-9_-]{11}$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Hash SHA-256 Base64URL fijo de 43 chars para mantener trabajo constante cuando el evento no existe
const DUMMY_CODE_HASH = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const EVENT_CODE_BODY_KEYS = new Set<string>(["eventId", "eventCode", "gateName"]);
const SCANS_SYNC_BODY_KEYS = new Set<string>(["cursor", "scans"]);
const SCAN_ITEM_KEYS = new Set<string>([
  "scanId",
  "ticketId",
  "qrNonce",
  "qrPayload",
  "scannedAtMs",
  "gateName",
  "offlineMode",
]);

type StaffTicketKind = "general" | "seated" | "table" | "cortesia" | "addon";
type StaffTicketStatus = "valid" | "checked_in" | "revoked";

interface StaffEventTicketSeed {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly ticketTypeKind: StaffTicketKind;
  readonly holderName: string;
  readonly seatLabel?: string | null | undefined;
  readonly status?: StaffTicketStatus | undefined;
  readonly keyVersion?: number | undefined;
}

interface StaffEventSeed {
  readonly eventId: string;
  readonly organizationId: string;
  readonly eventTitle: string;
  readonly activeKeyVersion: number;
  /** Exclusivamente llaves públicas SPKI Base64URL (jamás privadas). */
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly tickets?: readonly StaffEventTicketSeed[] | undefined;
}

interface RegisterStaffEventCodeInput {
  readonly id?: string | undefined;
  readonly eventId: string;
  readonly organizationId: string;
  readonly plainCode: string;
  readonly label: string;
  readonly validFromMs: number;
  readonly validUntilMs: number;
}

interface StaffEventCodeRecord {
  readonly id: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly codeHash: string;
  readonly label: string;
  readonly scope: "staff_door";
  readonly validFromMs: number;
  readonly validUntilMs: number;
  readonly revokedAtMs: number | null;
}

interface StoredStaffTicket {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly ticketTypeKind: StaffTicketKind;
  readonly holderName: string;
  readonly seatLabel: string | null;
  status: StaffTicketStatus;
  readonly keyVersion: number;
  checkedInAtMs: number | null;
  checkedInDeviceId: string | null;
  checkedInGateName: string | null;
  checkedInScanId: string | null;
  seq: number;
  updatedAtMs: number;
}

interface StoredRevokedNonce {
  readonly qrNonce: string;
  readonly reason: string;
  readonly revokedAtMs: number;
  readonly seq: number;
}

interface AuthoritativeScanWinner {
  readonly scanId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
}

interface StoredScanRecord {
  readonly scanId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
  readonly offlineMode: boolean;
  readonly outcome: "CANDIDATE" | "REVOKED_TICKET" | "UNKNOWN_TICKET";
  readonly revokedAtMs?: number | undefined;
  readonly revokeReason?: string | undefined;
}

interface StoredStaffEvent {
  readonly eventId: string;
  readonly organizationId: string;
  readonly eventTitle: string;
  activeKeyVersion: number;
  publicKeysByVersion: Record<number, string>;
  seq: number;
  readonly ticketsById: Map<string, StoredStaffTicket>;
  readonly ticketsByNonce: Map<string, StoredStaffTicket>;
  readonly revokedNonces: Map<string, StoredRevokedNonce>;
  readonly winnerByNonce: Map<string, AuthoritativeScanWinner>;
  readonly scanRecordsById: Map<string, StoredScanRecord>;
}

export interface StaffAuthEventCodeResponseDto {
  readonly token: string;
  readonly tokenType: "Bearer";
  readonly scope: "staff_door";
  readonly eventId: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly expiresAt: string;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
}

interface StaffManifestTicketDto {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly ticketTypeKind: StaffTicketKind;
  readonly holderName: string;
  readonly seatLabel: string | null;
  readonly status: StaffTicketStatus;
  readonly keyVersion: number;
  readonly checkedInAtMs: number | null;
  readonly checkedInDeviceId: string | null;
  readonly checkedInGateName: string | null;
  readonly checkedInScanId: string | null;
  readonly seq: number;
}

interface StaffManifestRevokedNonceDto {
  readonly qrNonce: string;
  readonly reason: string;
  readonly revokedAtMs: number;
  readonly seq: number;
}

export interface StaffManifestResponseDto {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly cursor: string;
  readonly nextCursor: string;
  readonly hasMore: boolean;
  readonly serverTimeMs: number;
  readonly tickets: readonly StaffManifestTicketDto[];
  readonly revokedNonces: readonly StaffManifestRevokedNonceDto[];
}

type StaffScanSyncItemResultDto =
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "ACCEPTED";
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "DUPLICATE_CONFLICT";
      readonly winnerScanId: string;
      readonly winnerDeviceId: string;
      readonly winnerGateName: string;
      readonly winnerScannedAtMs: number;
      readonly winnerScannedAtIso: string;
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "REVOKED_TICKET";
      readonly revokedAtMs: number;
      readonly revokeReason: string;
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "UNKNOWN_TICKET";
    };

interface StaffServerTicketUpdateDto {
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly status: StaffTicketStatus;
  readonly checkedInAtMs: number | null;
  readonly checkedInDeviceId: string | null;
  readonly checkedInGateName: string | null;
  readonly checkedInScanId: string | null;
  readonly seq: number;
}

export interface StaffScansSyncResponseDto {
  readonly eventId: string;
  readonly results: readonly StaffScanSyncItemResultDto[];
  readonly serverUpdates: readonly StaffServerTicketUpdateDto[];
  readonly revokedNonces: readonly StaffManifestRevokedNonceDto[];
  readonly nextCursor: string;
  readonly hasMore: boolean;
  readonly serverTimeMs: number;
}

interface StaffDoorTokenClaims {
  readonly v: 1;
  readonly typ: "staff_door";
  readonly scope: "staff_door";
  readonly jti: string;
  readonly sub: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly staffCodeId: string;
  readonly gateName: string;
  readonly iat: number;
  readonly exp: number;
}

interface RateLimitBucket {
  readonly windowStartMs: number;
  failedAttempts: number;
  totalAttempts: number;
}

type ProcessScanStoreResult =
  | { readonly ok: true; readonly result: StaffScanSyncItemResultDto }
  | { readonly ok: false; readonly code: "SCAN_ID_COLLISION" };

export interface StaffStore {
  registerEvent(seed: StaffEventSeed): void;
  setEventPublicKey(eventId: string, keyVersion: number, publicKeySpkiB64Url: string): boolean;
  upsertTicket(
    eventId: string,
    ticket: StaffEventTicketSeed,
    nowMs?: number,
  ): boolean;
  registerEventCode(input: RegisterStaffEventCodeInput): Promise<{ readonly id: string; readonly eventId: string }>;
  revokeEventCode(codeId: string, revokedAtMs?: number): boolean;
  isTicketCheckedIn(eventId: string, ticketId: string): boolean;
  revokeTicketNonce(eventId: string, qrNonce: string, reason: string, revokedAtMs?: number): boolean;
  getEvent(eventId: string): StoredStaffEvent | null;
  getEventCodeById(codeId: string): StaffEventCodeRecord | null;
  listEventCodesByEvent(eventId: string): readonly StaffEventCodeRecord[];
  processOfflineScan(input: {
    readonly eventId: string;
    readonly scanId: string;
    readonly ticketId: string;
    readonly qrNonce: string;
    readonly deviceId: string;
    readonly gateName: string;
    readonly scannedAtMs: number;
    readonly offlineMode: boolean;
    readonly nowMs: number;
  }): ProcessScanStoreResult;
  getAuthoritativeWinner(eventId: string, qrNonce: string): AuthoritativeScanWinner | null;
}

interface StaffTicketCheckedInEvent {
  readonly eventId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly scannedAtMs: number;
  readonly deviceId: string;
  readonly gateName: string;
}

export interface StaffRoutesOptions {
  readonly store?: StaffStore | undefined;
  readonly tokenSecretOverride?: string | undefined;
  readonly environmentOverride?: string | undefined;
  readonly maxTokenTtlMs?: number | undefined;
  readonly rateLimitWindowMs?: number | undefined;
  readonly rateLimitMaxFailed?: number | undefined;
  readonly rateLimitMaxTotal?: number | undefined;
  readonly rateLimitGlobalMaxFailed?: number | undefined;
  readonly rateLimitGlobalMaxTotal?: number | undefined;
  readonly maxPastOfflineWindowMs?: number | undefined;
  readonly onTicketCheckedIn?: ((event: StaffTicketCheckedInEvent) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

function compareScanPrecedence(
  a: Pick<AuthoritativeScanWinner, "scannedAtMs" | "deviceId" | "scanId">,
  b: Pick<AuthoritativeScanWinner, "scannedAtMs" | "deviceId" | "scanId">,
): number {
  if (a.scannedAtMs !== b.scannedAtMs) {
    return a.scannedAtMs < b.scannedAtMs ? -1 : 1;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId < b.deviceId ? -1 : 1;
  }
  if (a.scanId !== b.scanId) {
    return a.scanId < b.scanId ? -1 : 1;
  }
  return 0;
}

async function hashStaffEventCode(eventId: string, plainCode: string): Promise<string> {
  const normalizedCode = plainCode.trim().toUpperCase();
  return sha256Base64Url(`staff-event-code:v1:${eventId}:${normalizedCode}`);
}

interface SafeStaffAuditEvent {
  readonly event: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly code?: string | undefined;
  readonly requestId: string;
  readonly eventId?: string | undefined;
  readonly deviceId?: string | undefined;
  readonly gateName?: string | undefined;
  readonly staffCodeId?: string | undefined;
  readonly batchSize?: number | undefined;
  readonly acceptedCount?: number | undefined;
  readonly conflictCount?: number | undefined;
  readonly timestamp: string;
}

function emitSafeStaffAuditLog(entry: SafeStaffAuditEvent): void {
  // Emite JSON estructurado estrictamente sin códigos de evento, sin tokens, sin secretos ni PII
  console.info(JSON.stringify({ service: "eventos-api-core", domain: "staff", ...entry }));
}

function staffErrorResponse(
  c: Context<AuthAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const res = c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: c.get("requestId") ?? generateUuidV7(),
        ...(details ? { details } : {}),
      },
    },
    status,
  );
  res.headers.set("Cache-Control", "private, no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.headers.set(k, v);
    }
  }
  return res;
}

class InMemoryStaffStore implements StaffStore {
  private readonly events = new Map<string, StoredStaffEvent>();
  private readonly codesById = new Map<string, StaffEventCodeRecord>();
  private readonly codeIdsByEvent = new Map<string, string[]>();

  registerEvent(seed: StaffEventSeed): void {
    if (!isValidUuid(seed.eventId) || !isValidUuid(seed.organizationId)) {
      throw new RangeError("eventId y organizationId deben ser UUID válidos.");
    }
    const keyEntries = Object.entries(seed.publicKeysByVersion);
    if (keyEntries.length > 0 && !(seed.activeKeyVersion in seed.publicKeysByVersion)) {
      throw new RangeError("activeKeyVersion debe existir en publicKeysByVersion.");
    }
    const ed25519SpkiPrefix = new Uint8Array([
      0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ]);
    const sanitizedKeys: Record<number, string> = {};
    for (const [verRaw, spki] of keyEntries) {
      const ver = Number.parseInt(verRaw, 10);
      if (!Number.isSafeInteger(ver) || ver < 1 || ver > 32767) {
        throw new RangeError(`keyVersion inválido: ${verRaw}`);
      }
      const spkiBytes = decodeBase64UrlStrict(spki);
      const validSpki =
        spkiBytes !== null &&
        spkiBytes.byteLength === 44 &&
        ed25519SpkiPrefix.every((b, idx) => spkiBytes[idx] === b);
      if (!validSpki) {
        throw new RangeError(
          `Llave pública Ed25519 SPKI inválida para keyVersion=${ver} (prohibido material privado en manifiesto Staff).`,
        );
      }
      sanitizedKeys[ver] = spki;
    }

    const ticketsById = new Map<string, StoredStaffTicket>();
    const ticketsByNonce = new Map<string, StoredStaffTicket>();
    const revokedNonces = new Map<string, StoredRevokedNonce>();
    let seq = 0;
    const nowMs = Date.now();

    if (seed.tickets) {
      for (const item of seed.tickets) {
        seq += 1;
        const status: StaffTicketStatus = item.status ?? "valid";
        const ticket: StoredStaffTicket = {
          ticketId: item.ticketId,
          qrNonce: item.qrNonce,
          ticketTypeKind: item.ticketTypeKind,
          holderName: item.holderName,
          seatLabel: item.seatLabel ?? null,
          status,
          keyVersion: item.keyVersion ?? seed.activeKeyVersion,
          checkedInAtMs: null,
          checkedInDeviceId: null,
          checkedInGateName: null,
          checkedInScanId: null,
          seq,
          updatedAtMs: nowMs,
        };
        ticketsById.set(ticket.ticketId, ticket);
        ticketsByNonce.set(ticket.qrNonce, ticket);
        if (status === "revoked") {
          revokedNonces.set(ticket.qrNonce, {
            qrNonce: ticket.qrNonce,
            reason: "initial_revoked",
            revokedAtMs: nowMs,
            seq,
          });
        }
      }
    }

    this.events.set(seed.eventId, {
      eventId: seed.eventId,
      organizationId: seed.organizationId,
      eventTitle: seed.eventTitle,
      activeKeyVersion: seed.activeKeyVersion,
      publicKeysByVersion: sanitizedKeys,
      seq,
      ticketsById,
      ticketsByNonce,
      revokedNonces,
      winnerByNonce: new Map(),
      scanRecordsById: new Map(),
    });
  }

  setEventPublicKey(eventId: string, keyVersion: number, publicKeySpkiB64Url: string): boolean {
    const event = this.events.get(eventId);
    if (!event) return false;
    if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 32767) {
      return false;
    }
    const ed25519SpkiPrefix = new Uint8Array([
      0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ]);
    const spkiBytes = decodeBase64UrlStrict(publicKeySpkiB64Url);
    if (
      spkiBytes === null ||
      spkiBytes.byteLength !== 44 ||
      !ed25519SpkiPrefix.every((b, idx) => spkiBytes[idx] === b)
    ) {
      return false;
    }
    event.publicKeysByVersion[keyVersion] = publicKeySpkiB64Url;
    event.activeKeyVersion = keyVersion;
    return true;
  }

  upsertTicket(
    eventId: string,
    item: StaffEventTicketSeed,
    nowMs: number = Date.now(),
  ): boolean {
    const event = this.events.get(eventId);
    if (!event) return false;
    if (!isValidUuid(item.ticketId)) {
      return false;
    }
    const existing = event.ticketsById.get(item.ticketId);
    if (existing && existing.qrNonce !== item.qrNonce) {
      event.ticketsByNonce.delete(existing.qrNonce);
    }
    event.seq += 1;
    const status: StaffTicketStatus = item.status ?? "valid";
    const record: StoredStaffTicket = {
      ticketId: item.ticketId,
      qrNonce: item.qrNonce,
      ticketTypeKind: item.ticketTypeKind,
      holderName: item.holderName.trim(),
      seatLabel: item.seatLabel ?? null,
      status,
      keyVersion: item.keyVersion ?? event.activeKeyVersion,
      checkedInAtMs: existing?.checkedInAtMs ?? null,
      checkedInDeviceId: existing?.checkedInDeviceId ?? null,
      checkedInGateName: existing?.checkedInGateName ?? null,
      checkedInScanId: existing?.checkedInScanId ?? null,
      seq: event.seq,
      updatedAtMs: nowMs,
    };
    event.ticketsById.set(record.ticketId, record);
    event.ticketsByNonce.set(record.qrNonce, record);
    if (status === "revoked") {
      event.winnerByNonce.delete(record.qrNonce);
      event.revokedNonces.set(record.qrNonce, {
        qrNonce: record.qrNonce,
        reason: "revoked",
        revokedAtMs: nowMs,
        seq: event.seq,
      });
    }
    return true;
  }

  async registerEventCode(
    input: RegisterStaffEventCodeInput,
  ): Promise<{ readonly id: string; readonly eventId: string }> {
    if (!isValidUuid(input.eventId) || !isValidUuid(input.organizationId)) {
      throw new RangeError("eventId y organizationId deben ser UUID válidos.");
    }
    const normalizedCode = input.plainCode.trim().toUpperCase();
    if (!EVENT_CODE_RE.test(normalizedCode)) {
      throw new RangeError("El código de evento debe cumplir ^[A-Z0-9-]{6,32}$.");
    }
    const id = input.id ?? generateUuidV7();
    const codeHash = await hashStaffEventCode(input.eventId, normalizedCode);

    const record: StaffEventCodeRecord = {
      id,
      eventId: input.eventId,
      organizationId: input.organizationId,
      codeHash,
      label: input.label.trim(),
      scope: "staff_door",
      validFromMs: input.validFromMs,
      validUntilMs: input.validUntilMs,
      revokedAtMs: null,
    };

    this.codesById.set(id, record);
    const list = this.codeIdsByEvent.get(input.eventId);
    if (list) {
      list.push(id);
    } else {
      this.codeIdsByEvent.set(input.eventId, [id]);
    }

    return { id, eventId: input.eventId };
  }

  revokeEventCode(codeId: string, revokedAtMs: number = Date.now()): boolean {
    const existing = this.codesById.get(codeId);
    if (!existing) return false;
    this.codesById.set(codeId, { ...existing, revokedAtMs });
    return true;
  }

  isTicketCheckedIn(eventId: string, ticketId: string): boolean {
    const event = this.events.get(eventId);
    if (!event) return false;
    const ticket = event.ticketsById.get(ticketId);
    if (!ticket) return false;
    return ticket.status === "checked_in" || event.winnerByNonce.has(ticket.qrNonce);
  }

  revokeTicketNonce(
    eventId: string,
    qrNonce: string,
    reason: string,
    revokedAtMs: number = Date.now(),
  ): boolean {
    const event = this.events.get(eventId);
    if (!event) return false;
    event.seq += 1;
    event.revokedNonces.set(qrNonce, {
      qrNonce,
      reason,
      revokedAtMs,
      seq: event.seq,
    });
    // Limpiar ganador previo para impedir que reintentos idempotentes sigan devolviendo ACCEPTED
    event.winnerByNonce.delete(qrNonce);
    const ticket = event.ticketsByNonce.get(qrNonce);
    if (ticket) {
      ticket.status = "revoked";
      ticket.seq = event.seq;
      ticket.updatedAtMs = revokedAtMs;
    }
    return true;
  }

  getEvent(eventId: string): StoredStaffEvent | null {
    return this.events.get(eventId) ?? null;
  }

  getEventCodeById(codeId: string): StaffEventCodeRecord | null {
    return this.codesById.get(codeId) ?? null;
  }

  listEventCodesByEvent(eventId: string): readonly StaffEventCodeRecord[] {
    const ids = this.codeIdsByEvent.get(eventId);
    if (!ids) return [];
    const out: StaffEventCodeRecord[] = [];
    for (const id of ids) {
      const rec = this.codesById.get(id);
      if (rec) out.push(rec);
    }
    return out;
  }

  getAuthoritativeWinner(eventId: string, qrNonce: string): AuthoritativeScanWinner | null {
    return this.events.get(eventId)?.winnerByNonce.get(qrNonce) ?? null;
  }

  processOfflineScan(input: {
    readonly eventId: string;
    readonly scanId: string;
    readonly ticketId: string;
    readonly qrNonce: string;
    readonly deviceId: string;
    readonly gateName: string;
    readonly scannedAtMs: number;
    readonly offlineMode: boolean;
    readonly nowMs: number;
  }): ProcessScanStoreResult {
    const event = this.events.get(input.eventId);
    if (!event) {
      return {
        ok: true,
        result: {
          scanId: input.scanId,
          ticketId: input.ticketId,
          qrNonce: input.qrNonce,
          status: "UNKNOWN_TICKET",
        },
      };
    }

    // 1. Idempotencia estricta por scanId (chequeando colisión primero y revocación después)
    const existingRecord = event.scanRecordsById.get(input.scanId);
    if (existingRecord) {
      if (
        existingRecord.deviceId !== input.deviceId ||
        existingRecord.ticketId !== input.ticketId ||
        existingRecord.qrNonce !== input.qrNonce
      ) {
        return { ok: false, code: "SCAN_ID_COLLISION" };
      }

      // Si el boleto/nonce fue revocado con posterioridad, siempre responder REVOKED_TICKET
      const revokedNow = event.revokedNonces.get(existingRecord.qrNonce);
      if (revokedNow) {
        return {
          ok: true,
          result: {
            scanId: existingRecord.scanId,
            ticketId: existingRecord.ticketId,
            qrNonce: existingRecord.qrNonce,
            status: "REVOKED_TICKET",
            revokedAtMs: revokedNow.revokedAtMs,
            revokeReason: revokedNow.reason,
          },
        };
      }

      if (existingRecord.outcome === "REVOKED_TICKET") {
        return {
          ok: true,
          result: {
            scanId: existingRecord.scanId,
            ticketId: existingRecord.ticketId,
            qrNonce: existingRecord.qrNonce,
            status: "REVOKED_TICKET",
            revokedAtMs: existingRecord.revokedAtMs ?? input.nowMs,
            revokeReason: existingRecord.revokeReason ?? "revoked",
          },
        };
      }

      if (existingRecord.outcome === "UNKNOWN_TICKET") {
        return {
          ok: true,
          result: {
            scanId: existingRecord.scanId,
            ticketId: existingRecord.ticketId,
            qrNonce: existingRecord.qrNonce,
            status: "UNKNOWN_TICKET",
          },
        };
      }

      const currentWinner = event.winnerByNonce.get(existingRecord.qrNonce);
      if (currentWinner && currentWinner.scanId === existingRecord.scanId) {
        return {
          ok: true,
          result: {
            scanId: existingRecord.scanId,
            ticketId: existingRecord.ticketId,
            qrNonce: existingRecord.qrNonce,
            status: "ACCEPTED",
          },
        };
      }

      if (currentWinner) {
        return {
          ok: true,
          result: {
            scanId: existingRecord.scanId,
            ticketId: existingRecord.ticketId,
            qrNonce: existingRecord.qrNonce,
            status: "DUPLICATE_CONFLICT",
            winnerScanId: currentWinner.scanId,
            winnerDeviceId: currentWinner.deviceId,
            winnerGateName: currentWinner.gateName,
            winnerScannedAtMs: currentWinner.scannedAtMs,
            winnerScannedAtIso: new Date(currentWinner.scannedAtMs).toISOString(),
          },
        };
      }
    }

    const MAX_SCAN_RECORDS_PER_EVENT = 100_000;
    const storeScanRecord = (record: StoredScanRecord): void => {
      if (event.scanRecordsById.size >= MAX_SCAN_RECORDS_PER_EVENT) {
        const oldestKey = event.scanRecordsById.keys().next().value;
        if (oldestKey !== undefined) {
          event.scanRecordsById.delete(oldestKey);
        }
      }
      event.scanRecordsById.set(record.scanId, record);
    };

    // 2. Verificar revocación de nonce antes de evaluar check-in
    const revoked = event.revokedNonces.get(input.qrNonce);
    if (revoked) {
      storeScanRecord({
        scanId: input.scanId,
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        deviceId: input.deviceId,
        gateName: input.gateName,
        scannedAtMs: input.scannedAtMs,
        offlineMode: input.offlineMode,
        outcome: "REVOKED_TICKET",
        revokedAtMs: revoked.revokedAtMs,
        revokeReason: revoked.reason,
      });
      return {
        ok: true,
        result: {
          scanId: input.scanId,
          ticketId: input.ticketId,
          qrNonce: input.qrNonce,
          status: "REVOKED_TICKET",
          revokedAtMs: revoked.revokedAtMs,
          revokeReason: revoked.reason,
        },
      };
    }

    // 3. Verificar existencia y correspondencia exacta de boleto + nonce
    // No persistir UNKNOWN_TICKET indefinidamente en scanRecordsById para evitar OOM por flood de QRs falsos
    const ticket = event.ticketsById.get(input.ticketId);
    if (!ticket) {
      return {
        ok: true,
        result: {
          scanId: input.scanId,
          ticketId: input.ticketId,
          qrNonce: input.qrNonce,
          status: "UNKNOWN_TICKET",
        },
      };
    }

    if (ticket.status === "revoked" || ticket.qrNonce !== input.qrNonce) {
      const reason = ticket.qrNonce !== input.qrNonce ? "nonce_rotated" : "ticket_revoked";
      storeScanRecord({
        scanId: input.scanId,
        ticketId: input.ticketId,
        qrNonce: input.qrNonce,
        deviceId: input.deviceId,
        gateName: input.gateName,
        scannedAtMs: input.scannedAtMs,
        offlineMode: input.offlineMode,
        outcome: "REVOKED_TICKET",
        revokedAtMs: ticket.updatedAtMs,
        revokeReason: reason,
      });
      return {
        ok: true,
        result: {
          scanId: input.scanId,
          ticketId: input.ticketId,
          qrNonce: input.qrNonce,
          status: "REVOKED_TICKET",
          revokedAtMs: ticket.updatedAtMs,
          revokeReason: reason,
        },
      };
    }

    // 4. Resolución determinista multi-puerta por mínimo `(scannedAtMs, deviceId, scanId)`
    const candidate: AuthoritativeScanWinner = {
      scanId: input.scanId,
      ticketId: input.ticketId,
      qrNonce: input.qrNonce,
      deviceId: input.deviceId,
      gateName: input.gateName,
      scannedAtMs: input.scannedAtMs,
    };

    storeScanRecord({
      scanId: input.scanId,
      ticketId: input.ticketId,
      qrNonce: input.qrNonce,
      deviceId: input.deviceId,
      gateName: input.gateName,
      scannedAtMs: input.scannedAtMs,
      offlineMode: input.offlineMode,
      outcome: "CANDIDATE",
    });

    const priorWinner = event.winnerByNonce.get(input.qrNonce);
    if (!priorWinner || compareScanPrecedence(candidate, priorWinner) < 0) {
      event.seq += 1;
      event.winnerByNonce.set(input.qrNonce, candidate);
      ticket.status = "checked_in";
      ticket.checkedInAtMs = candidate.scannedAtMs;
      ticket.checkedInDeviceId = candidate.deviceId;
      ticket.checkedInGateName = candidate.gateName;
      ticket.checkedInScanId = candidate.scanId;
      ticket.seq = event.seq;
      ticket.updatedAtMs = input.nowMs;

      return {
        ok: true,
        result: {
          scanId: candidate.scanId,
          ticketId: candidate.ticketId,
          qrNonce: candidate.qrNonce,
          status: "ACCEPTED",
        },
      };
    }

    return {
      ok: true,
      result: {
        scanId: candidate.scanId,
        ticketId: candidate.ticketId,
        qrNonce: candidate.qrNonce,
        status: "DUPLICATE_CONFLICT",
        winnerScanId: priorWinner.scanId,
        winnerDeviceId: priorWinner.deviceId,
        winnerGateName: priorWinner.gateName,
        winnerScannedAtMs: priorWinner.scannedAtMs,
        winnerScannedAtIso: new Date(priorWinner.scannedAtMs).toISOString(),
      },
    };
  }
}

export function createStaffStore(): StaffStore {
  return new InMemoryStaffStore();
}

async function signStaffDoorToken(
  secret: string,
  claims: StaffDoorTokenClaims,
): Promise<string> {
  const payloadB64Url = encodeBase64Url(utf8Encode(JSON.stringify(claims)));
  const macB64Url = await hmacSha256Base64Url(secret, `staff-door-token:v1:${payloadB64Url}`);
  return `v1.${payloadB64Url}.${macB64Url}`;
}

async function verifyStaffDoorToken(
  secret: string,
  rawToken: string,
): Promise<{ readonly valid: true; readonly claims: StaffDoorTokenClaims } | { readonly valid: false }> {
  if (rawToken.length < 40 || rawToken.length > MAX_BEARER_TOKEN_LENGTH) {
    return { valid: false };
  }
  const parts = rawToken.split(".");
  if (parts.length !== 3) return { valid: false };
  const [version, payloadB64Url, providedMac] = parts;
  if (version !== "v1" || !payloadB64Url || !providedMac) {
    return { valid: false };
  }

  const expectedMac = await hmacSha256Base64Url(secret, `staff-door-token:v1:${payloadB64Url}`);
  const macValid = await timingSafeEqualString(providedMac, expectedMac);
  if (!macValid) return { valid: false };

  const payloadBytes = decodeBase64UrlStrict(payloadB64Url);
  if (!payloadBytes) return { valid: false };
  const decoded = utf8DecodeStrict(payloadBytes);
  if (!decoded) return { valid: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { valid: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false };
  }

  const v: unknown = Reflect.get(parsed, "v");
  const typ: unknown = Reflect.get(parsed, "typ");
  const scope: unknown = Reflect.get(parsed, "scope");
  const jti: unknown = Reflect.get(parsed, "jti");
  const sub: unknown = Reflect.get(parsed, "sub");
  const eventId: unknown = Reflect.get(parsed, "eventId");
  const organizationId: unknown = Reflect.get(parsed, "organizationId");
  const staffCodeId: unknown = Reflect.get(parsed, "staffCodeId");
  const gateName: unknown = Reflect.get(parsed, "gateName");
  const iat: unknown = Reflect.get(parsed, "iat");
  const exp: unknown = Reflect.get(parsed, "exp");

  if (
    v !== 1 ||
    typ !== "staff_door" ||
    scope !== "staff_door" ||
    typeof jti !== "string" ||
    !isValidUuid(jti) ||
    typeof sub !== "string" ||
    !DEVICE_ID_RE.test(sub) ||
    typeof eventId !== "string" ||
    !isValidUuid(eventId) ||
    typeof organizationId !== "string" ||
    !isValidUuid(organizationId) ||
    typeof staffCodeId !== "string" ||
    !isValidUuid(staffCodeId) ||
    typeof gateName !== "string" ||
    gateName.length < 2 ||
    gateName.length > 80 ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= iat
  ) {
    return { valid: false };
  }

  return {
    valid: true,
    claims: {
      v: 1,
      typ: "staff_door",
      scope: "staff_door",
      jti,
      sub,
      eventId,
      organizationId,
      staffCodeId,
      gateName,
      iat,
      exp,
    },
  };
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  if (!/^Bearer\s+/i.test(authorizationHeader)) return null;
  const token = authorizationHeader.replace(/^Bearer\s+/i, "").trim();
  if (token.length === 0 || token.length > MAX_BEARER_TOKEN_LENGTH || /\s/.test(token)) {
    return null;
  }
  return token;
}

function parseGateName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 80 || hasControlChars(trimmed)) {
    return null;
  }
  return trimmed;
}

export function createStaffRoutes(options: StaffRoutesOptions = {}): Hono<AuthAppEnv> {
  const store = options.store ?? createStaffStore();
  const nowFn = options.now ?? (() => Date.now());
  const maxTokenTtlMs = Math.max(60_000, options.maxTokenTtlMs ?? DEFAULT_MAX_TOKEN_TTL_MS);
  const rateLimitWindowMs = Math.max(1_000, options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS);
  const rateLimitMaxFailed = Math.max(1, options.rateLimitMaxFailed ?? DEFAULT_RATE_LIMIT_MAX_FAILED);
  const rateLimitMaxTotal = Math.max(rateLimitMaxFailed, options.rateLimitMaxTotal ?? DEFAULT_RATE_LIMIT_MAX_TOTAL);
  const rateLimitGlobalMaxFailed = Math.max(
    rateLimitMaxFailed,
    options.rateLimitGlobalMaxFailed ?? rateLimitMaxFailed * 3,
  );
  const rateLimitGlobalMaxTotal = Math.max(
    rateLimitGlobalMaxFailed,
    options.rateLimitGlobalMaxTotal ?? rateLimitMaxTotal * 3,
  );
  const maxPastOfflineWindowMs = Math.max(
    60_000,
    options.maxPastOfflineWindowMs ?? MAX_PAST_OFFLINE_WINDOW_MS,
  );

  // Buckets independientes: un atacante rotando eventIds jamás puede desalojar su bucket global por IP
  const eventRateLimitBuckets = new Map<string, RateLimitBucket>();
  const globalIpRateLimitBuckets = new Map<string, RateLimitBucket>();

  let devEphemeralSecret: string | null = null;
  const getDevEphemeralSecret = (): string => {
    if (!devEphemeralSecret) {
      devEphemeralSecret = randomBase64Url(32);
    }
    return devEphemeralSecret;
  };

  const resolveRuntimeConfig = (
    env: Env | undefined,
  ): { readonly environment: string; readonly secret: string | null } => {
    const rawEnvironment =
      options.environmentOverride !== undefined
        ? options.environmentOverride.trim()
        : readOptionalEnvValue(env, "ENVIRONMENT");
    // Fail-closed por defecto: si falta ENVIRONMENT o es staging/preview/desconocido, exige secreto explícito
    const environment = rawEnvironment && rawEnvironment.length > 0 ? rawEnvironment : "production";
    const configured =
      options.tokenSecretOverride ??
      readOptionalEnvValue(env, "STAFF_TOKEN_SECRET") ??
      readOptionalEnvValue(env, "BETTER_AUTH_SECRET");

    if (configured) {
      if (utf8Encode(configured).byteLength < MIN_SECRET_BYTES) {
        return { environment, secret: null };
      }
      return { environment, secret: configured };
    }

    if (environment === "development" || environment === "test") {
      return { environment, secret: getDevEphemeralSecret() };
    }
    return { environment, secret: null };
  };

  const checkRateLimitBucket = (
    buckets: Map<string, RateLimitBucket>,
    bucketKey: string,
    nowMs: number,
    maxFailed: number,
    maxTotal: number,
  ): { readonly allowed: true; readonly bucket: RateLimitBucket } | { readonly allowed: false; readonly retryAfterSeconds: number } => {
    if (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [key, b] of buckets.entries()) {
        if (nowMs - b.windowStartMs >= rateLimitWindowMs) {
          buckets.delete(key);
        }
      }
      if (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        // Evitar desalojar buckets actualmente bloqueados si existen buckets no bloqueados
        let victimKey: string | undefined;
        for (const [key, b] of buckets.entries()) {
          if (b.failedAttempts < maxFailed && b.totalAttempts < maxTotal) {
            victimKey = key;
            break;
          }
        }
        const fallbackKey = victimKey ?? buckets.keys().next().value;
        if (fallbackKey !== undefined) {
          buckets.delete(fallbackKey);
        }
      }
    }
    let bucket = buckets.get(bucketKey);
    if (!bucket || nowMs - bucket.windowStartMs >= rateLimitWindowMs) {
      bucket = { windowStartMs: nowMs, failedAttempts: 0, totalAttempts: 0 };
      buckets.set(bucketKey, bucket);
    }
    if (bucket.failedAttempts >= maxFailed || bucket.totalAttempts >= maxTotal) {
      const remainingMs = Math.max(1_000, bucket.windowStartMs + rateLimitWindowMs - nowMs);
      return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1_000) };
    }
    return { allowed: true, bucket };
  };

  const authenticateStaffEventRequest = async (
    c: Context<AuthAppEnv>,
    routeEventId: string,
  ): Promise<
    | { readonly ok: true; readonly claims: StaffDoorTokenClaims; readonly nowMs: number }
    | { readonly ok: false; readonly response: Response }
  > => {
    const requestId = c.get("requestId") ?? generateUuidV7();
    const nowMs = nowFn();

    if (!isValidUuid(routeEventId)) {
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "eventId debe ser un UUID válido.",
          false,
        ),
      };
    }

    const { secret } = resolveRuntimeConfig(c.env);
    if (!secret) {
      emitSafeStaffAuditLog({
        event: "staff.auth.config_missing",
        outcome: "error",
        code: "STAFF_AUTH_UNAVAILABLE",
        requestId,
        eventId: routeEventId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          503,
          "STAFF_AUTH_UNAVAILABLE",
          "Servicio de autenticación Staff no disponible.",
          true,
        ),
      };
    }

    const rawToken = extractBearerToken(c.req.header("Authorization"));
    if (!rawToken) {
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          401,
          "AUTH_REQUIRED",
          "Se requiere encabezado Authorization: Bearer con token de puerta Staff.",
          false,
        ),
      };
    }

    const verified = await verifyStaffDoorToken(secret, rawToken);
    if (!verified.valid) {
      emitSafeStaffAuditLog({
        event: "staff.token.verify",
        outcome: "deny",
        code: "INVALID_STAFF_TOKEN",
        requestId,
        eventId: routeEventId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          401,
          "INVALID_STAFF_TOKEN",
          "Token de dispositivo Staff inválido.",
          false,
        ),
      };
    }

    const claims = verified.claims;
    const nowSec = Math.floor(nowMs / 1_000);
    if (nowSec >= claims.exp) {
      emitSafeStaffAuditLog({
        event: "staff.token.expired",
        outcome: "deny",
        code: "STAFF_TOKEN_EXPIRED",
        requestId,
        eventId: routeEventId,
        deviceId: claims.sub,
        staffCodeId: claims.staffCodeId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          401,
          "STAFF_TOKEN_EXPIRED",
          "El token del dispositivo Staff ha expirado. Reactiva con un código vigente.",
          false,
        ),
      };
    }

    // Revocación remota inmediata del código de evento invalida todos los tokens emitidos por él
    const codeRecord = store.getEventCodeById(claims.staffCodeId);
    if (!codeRecord || codeRecord.revokedAtMs !== null || nowMs >= codeRecord.validUntilMs) {
      emitSafeStaffAuditLog({
        event: "staff.token.revoked",
        outcome: "deny",
        code: "STAFF_TOKEN_REVOKED",
        requestId,
        eventId: routeEventId,
        deviceId: claims.sub,
        staffCodeId: claims.staffCodeId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          401,
          "STAFF_TOKEN_REVOKED",
          "El código de acceso Staff fue revocado o expiró.",
          false,
        ),
      };
    }

    // Barrera anti-IDOR cross-event: el token `staff_door` está estrictamente acotado a un único eventId
    if (claims.eventId !== routeEventId) {
      emitSafeStaffAuditLog({
        event: "staff.scope.cross_event_denied",
        outcome: "deny",
        code: "STAFF_EVENT_SCOPE_MISMATCH",
        requestId,
        eventId: routeEventId,
        deviceId: claims.sub,
        staffCodeId: claims.staffCodeId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          403,
          "STAFF_EVENT_SCOPE_MISMATCH",
          "El token Staff no tiene permiso para operar en este evento.",
          false,
        ),
      };
    }

    // Prevención de robo/suplantación de X-Staff-Device-Id
    const headerDeviceId = c.req.header("X-Staff-Device-Id")?.trim() ?? "";
    const deviceMatches =
      headerDeviceId.length > 0 && (await timingSafeEqualString(headerDeviceId, claims.sub));
    if (!deviceMatches) {
      emitSafeStaffAuditLog({
        event: "staff.device.mismatch_denied",
        outcome: "deny",
        code: "STAFF_DEVICE_MISMATCH",
        requestId,
        eventId: routeEventId,
        deviceId: claims.sub,
        staffCodeId: claims.staffCodeId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return {
        ok: false,
        response: staffErrorResponse(
          c,
          403,
          "STAFF_DEVICE_MISMATCH",
          "El encabezado X-Staff-Device-Id no coincide con el dispositivo autenticado en el token.",
          false,
        ),
      };
    }

    return { ok: true, claims, nowMs };
  };

  const router = new Hono<AuthAppEnv>();

  router.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });

  /**
   * POST /api/v1/staff/auth/event-code
   */
  router.post("/auth/event-code", async (c) => {
    const requestId = c.get("requestId") ?? generateUuidV7();
    const nowMs = nowFn();
    const { environment, secret } = resolveRuntimeConfig(c.env);

    if (!secret) {
      emitSafeStaffAuditLog({
        event: "staff.auth.config_missing",
        outcome: "error",
        code: "STAFF_AUTH_UNAVAILABLE",
        requestId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        503,
        "STAFF_AUTH_UNAVAILABLE",
        "La autenticación Staff no está configurada correctamente en este entorno.",
        true,
      );
    }

    const deviceId = c.req.header("X-Staff-Device-Id")?.trim() ?? "";
    if (!DEVICE_ID_RE.test(deviceId)) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "El encabezado X-Staff-Device-Id es obligatorio y debe cumplir ^[A-Za-z0-9_.:-]{6,128}$.",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return staffErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, EVENT_CODE_BODY_KEYS);
    if (!body) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Payload inválido o con campos no permitidos.",
        false,
      );
    }

    const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
    const rawCode = typeof body.eventCode === "string" ? body.eventCode.trim().toUpperCase() : "";
    const gateName = parseGateName(body.gateName);

    if (!isValidUuid(eventId) || !EVENT_CODE_RE.test(rawCode) || !gateName) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "eventId (UUID), eventCode (6..32 alfanumérico) y gateName (2..80 chars) son obligatorios.",
        false,
      );
    }

    // Rate-limit global por IP (anti-spraying rotando eventIds) + bucket acotado por (IP, eventId)
    const ipTrustEnv =
      environment === "development" || environment === "test" ? environment : "production";
    const clientIp = extractClientIp(c.req.raw, ipTrustEnv);
    const globalIpCheck = checkRateLimitBucket(
      globalIpRateLimitBuckets,
      `ip:${clientIp}`,
      nowMs,
      rateLimitGlobalMaxFailed,
      rateLimitGlobalMaxTotal,
    );
    if (!globalIpCheck.allowed) {
      emitSafeStaffAuditLog({
        event: "staff.auth.rate_limited_global_ip",
        outcome: "deny",
        code: "RATE_LIMITED",
        requestId,
        eventId,
        deviceId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        "Demasiados intentos de activación Staff desde esta dirección IP. Intenta nuevamente más tarde.",
        true,
        { retry_after_seconds: globalIpCheck.retryAfterSeconds },
        { "Retry-After": String(globalIpCheck.retryAfterSeconds) },
      );
    }

    const eventRateCheck = checkRateLimitBucket(
      eventRateLimitBuckets,
      `${clientIp}:${eventId}`,
      nowMs,
      rateLimitMaxFailed,
      rateLimitMaxTotal,
    );
    if (!eventRateCheck.allowed) {
      emitSafeStaffAuditLog({
        event: "staff.auth.rate_limited",
        outcome: "deny",
        code: "RATE_LIMITED",
        requestId,
        eventId,
        deviceId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        "Demasiados intentos de activación Staff. Intenta nuevamente más tarde.",
        true,
        { retry_after_seconds: eventRateCheck.retryAfterSeconds },
        { "Retry-After": String(eventRateCheck.retryAfterSeconds) },
      );
    }

    globalIpCheck.bucket.totalAttempts += 1;
    eventRateCheck.bucket.totalAttempts += 1;

    const recordFailedAuthAttempt = (): void => {
      globalIpCheck.bucket.failedAttempts += 1;
      eventRateCheck.bucket.failedAttempts += 1;
    };

    // Comparación en tiempo constante sobre digests SHA-256 sin retorno temprano;
    // preferir un código activo (no revocado ni expirado) sobre uno revocado/expirado con el mismo hash
    const candidateHash = await hashStaffEventCode(eventId, rawCode);
    const codes = store.listEventCodesByEvent(eventId);
    let matchedRecord: StaffEventCodeRecord | null = null;
    let activeMatchedRecord: StaffEventCodeRecord | null = null;

    if (codes.length === 0) {
      await timingSafeEqualString(candidateHash, DUMMY_CODE_HASH);
    } else {
      for (const rec of codes) {
        const isEqual = await timingSafeEqualString(candidateHash, rec.codeHash);
        if (isEqual) {
          const isActive =
            rec.revokedAtMs === null && rec.validFromMs <= nowMs && rec.validUntilMs > nowMs;
          if (isActive && activeMatchedRecord === null) {
            activeMatchedRecord = rec;
          }
          if (matchedRecord === null) {
            matchedRecord = rec;
          }
        }
      }
      if (activeMatchedRecord !== null) {
        matchedRecord = activeMatchedRecord;
      }
    }

    if (!matchedRecord) {
      recordFailedAuthAttempt();
      emitSafeStaffAuditLog({
        event: "staff.auth.event_code",
        outcome: "deny",
        code: "INVALID_EVENT_CODE",
        requestId,
        eventId,
        deviceId,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        401,
        "INVALID_EVENT_CODE",
        "Código de evento inválido.",
        false,
      );
    }

    if (matchedRecord.revokedAtMs !== null) {
      recordFailedAuthAttempt();
      emitSafeStaffAuditLog({
        event: "staff.auth.event_code",
        outcome: "deny",
        code: "EVENT_CODE_REVOKED",
        requestId,
        eventId,
        deviceId,
        staffCodeId: matchedRecord.id,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        401,
        "EVENT_CODE_REVOKED",
        "El código de evento fue revocado por el supervisor.",
        false,
      );
    }

    const iatSec = Math.floor(nowMs / 1_000);
    const tokenExpMs = Math.min(matchedRecord.validUntilMs, nowMs + maxTokenTtlMs);
    const expSec = Math.floor(tokenExpMs / 1_000);

    if (nowMs < matchedRecord.validFromMs || nowMs >= matchedRecord.validUntilMs || expSec <= iatSec) {
      recordFailedAuthAttempt();
      emitSafeStaffAuditLog({
        event: "staff.auth.event_code",
        outcome: "deny",
        code: "EVENT_CODE_EXPIRED",
        requestId,
        eventId,
        deviceId,
        staffCodeId: matchedRecord.id,
        timestamp: new Date(nowMs).toISOString(),
      });
      return staffErrorResponse(
        c,
        401,
        "EVENT_CODE_EXPIRED",
        "El código de evento está fuera de su ventana de vigencia.",
        false,
      );
    }

    const eventRecord = store.getEvent(eventId);
    if (!eventRecord) {
      recordFailedAuthAttempt();
      return staffErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const activePublicKey = eventRecord.publicKeysByVersion[eventRecord.activeKeyVersion];
    if (!activePublicKey) {
      return staffErrorResponse(
        c,
        503,
        "STAFF_EVENT_KEYS_UNAVAILABLE",
        "El evento no tiene llave pública Ed25519 activa.",
        true,
      );
    }

    const claims: StaffDoorTokenClaims = {
      v: 1,
      typ: "staff_door",
      scope: "staff_door",
      jti: generateUuidV7(nowMs),
      sub: deviceId,
      eventId: matchedRecord.eventId,
      organizationId: matchedRecord.organizationId,
      staffCodeId: matchedRecord.id,
      gateName,
      iat: iatSec,
      exp: expSec,
    };

    const token = await signStaffDoorToken(secret, claims);

    emitSafeStaffAuditLog({
      event: "staff.auth.event_code",
      outcome: "allow",
      requestId,
      eventId: matchedRecord.eventId,
      deviceId,
      gateName,
      staffCodeId: matchedRecord.id,
      timestamp: new Date(nowMs).toISOString(),
    });

    const payload: StaffAuthEventCodeResponseDto = {
      token,
      tokenType: "Bearer",
      scope: "staff_door",
      eventId: matchedRecord.eventId,
      deviceId,
      gateName,
      expiresAt: new Date(claims.exp * 1_000).toISOString(),
      keyVersion: eventRecord.activeKeyVersion,
      publicKeySpkiB64Url: activePublicKey,
      publicKeysByVersion: eventRecord.publicKeysByVersion,
    };

    return c.json(payload, 200);
  });

  /**
   * GET /api/v1/staff/events/:eventId/manifest?cursor=...&limit=...
   */
  router.get("/events/:eventId/manifest", async (c) => {
    const routeEventId = c.req.param("eventId");
    const auth = await authenticateStaffEventRequest(c, routeEventId);
    if (!auth.ok) return auth.response;

    const rawCursor = c.req.query("cursor") ?? "0";
    if (!CURSOR_RE.test(rawCursor)) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Parámetro cursor inválido (debe ser un entero decimal no negativo).",
        false,
      );
    }
    const cursorNum = Number.parseInt(rawCursor, 10);

    const rawLimit = c.req.query("limit");
    let limit = DEFAULT_MANIFEST_LIMIT;
    if (rawLimit !== undefined) {
      if (!/^\d{1,5}$/.test(rawLimit)) {
        return staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `limit debe ser un entero entre 1 y ${MAX_MANIFEST_LIMIT}.`,
          false,
        );
      }
      limit = Number.parseInt(rawLimit, 10);
      if (limit < 1 || limit > MAX_MANIFEST_LIMIT) {
        return staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `limit debe ser un entero entre 1 y ${MAX_MANIFEST_LIMIT}.`,
          false,
        );
      }
    }

    const eventRecord = store.getEvent(routeEventId);
    if (!eventRecord) {
      return staffErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const activePublicKey = eventRecord.publicKeysByVersion[eventRecord.activeKeyVersion];
    if (!activePublicKey) {
      return staffErrorResponse(
        c,
        503,
        "STAFF_EVENT_KEYS_UNAVAILABLE",
        "Llave pública Ed25519 del evento no disponible.",
        true,
      );
    }

    const deltaTickets: StaffManifestTicketDto[] = [];
    for (const ticket of eventRecord.ticketsById.values()) {
      if (ticket.seq > cursorNum) {
        deltaTickets.push({
          ticketId: ticket.ticketId,
          qrNonce: ticket.qrNonce,
          ticketTypeKind: ticket.ticketTypeKind,
          holderName: ticket.holderName,
          seatLabel: ticket.seatLabel,
          status: ticket.status,
          keyVersion: ticket.keyVersion,
          checkedInAtMs: ticket.checkedInAtMs,
          checkedInDeviceId: ticket.checkedInDeviceId,
          checkedInGateName: ticket.checkedInGateName,
          checkedInScanId: ticket.checkedInScanId,
          seq: ticket.seq,
        });
      }
    }
    deltaTickets.sort((a, b) => a.seq - b.seq);

    const hasMore = deltaTickets.length > limit;
    const pageTickets = hasMore ? deltaTickets.slice(0, limit) : deltaTickets;
    const maxTicketSeqInPage =
      pageTickets.length > 0 ? pageTickets[pageTickets.length - 1]!.seq : cursorNum;

    const deltaRevoked: StaffManifestRevokedNonceDto[] = [];
    for (const rev of eventRecord.revokedNonces.values()) {
      if (rev.seq > cursorNum && (!hasMore || rev.seq <= maxTicketSeqInPage)) {
        deltaRevoked.push({
          qrNonce: rev.qrNonce,
          reason: rev.reason,
          revokedAtMs: rev.revokedAtMs,
          seq: rev.seq,
        });
      }
    }
    deltaRevoked.sort((a, b) => a.seq - b.seq);

    const nextCursor = hasMore
      ? String(maxTicketSeqInPage)
      : String(Math.max(cursorNum, eventRecord.seq));

    const payload: StaffManifestResponseDto = {
      eventId: eventRecord.eventId,
      eventTitle: eventRecord.eventTitle,
      keyVersion: eventRecord.activeKeyVersion,
      publicKeySpkiB64Url: activePublicKey,
      publicKeysByVersion: eventRecord.publicKeysByVersion,
      cursor: rawCursor,
      nextCursor,
      hasMore,
      serverTimeMs: auth.nowMs,
      tickets: pageTickets,
      revokedNonces: deltaRevoked,
    };

    return c.json(payload, 200);
  });

  /**
   * POST /api/v1/staff/events/:eventId/scans/sync
   */
  router.post("/events/:eventId/scans/sync", async (c) => {
    const requestId = c.get("requestId") ?? generateUuidV7();
    const routeEventId = c.req.param("eventId");
    const auth = await authenticateStaffEventRequest(c, routeEventId);
    if (!auth.ok) return auth.response;

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return staffErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, SCANS_SYNC_BODY_KEYS);
    if (!body) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Payload inválido o con campos no permitidos.",
        false,
      );
    }

    const rawCursor = body.cursor === undefined ? "0" : body.cursor;
    if (typeof rawCursor !== "string" || !CURSOR_RE.test(rawCursor)) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "cursor debe ser una cadena entera decimal no negativa.",
        false,
      );
    }
    const sinceCursorNum = Number.parseInt(rawCursor, 10);

    if (!Array.isArray(body.scans)) {
      return staffErrorResponse(c, 400, "VALIDATION_ERROR", "scans debe ser un arreglo.", false);
    }
    if (body.scans.length > MAX_SYNC_BATCH_SIZE) {
      return staffErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        `Cada lote de sincronización admite máximo ${MAX_SYNC_BATCH_SIZE} escaneos.`,
        false,
      );
    }

    interface ParsedSyncScan {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly qrPayload: string;
      readonly scannedAtMs: number;
      readonly gateName: string;
      readonly offlineMode: boolean;
    }

    // AUD2-05: Acotar timestamps al momento de emisión del token (iat - 5m), y en modo online ±5m de serverTime
    const minTokenIssuedScanMs = auth.claims.iat * 1_000 - MAX_FUTURE_CLOCK_SKEW_MS;
    const minAllowedScanTimestampMs = Math.max(
      MIN_VALID_SCAN_TIMESTAMP_MS,
      auth.nowMs - maxPastOfflineWindowMs,
      minTokenIssuedScanMs,
    );

    const parsedScans: ParsedSyncScan[] = [];
    const seenInBatch = new Map<string, { ticketId: string; qrNonce: string }>();

    for (let i = 0; i < body.scans.length; i += 1) {
      const itemObj = parseStrictJsonObject(body.scans[i], SCAN_ITEM_KEYS);
      if (!itemObj) {
        return staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `scans[${i}] contiene estructura inválida o campos no permitidos.`,
          false,
        );
      }

      const scanId = typeof itemObj.scanId === "string" ? itemObj.scanId.trim() : "";
      const ticketId = typeof itemObj.ticketId === "string" ? itemObj.ticketId.trim() : "";
      const qrNonce = typeof itemObj.qrNonce === "string" ? itemObj.qrNonce.trim() : "";
      const qrPayload = typeof itemObj.qrPayload === "string" ? itemObj.qrPayload.trim() : "";
      const scannedAtMs = itemObj.scannedAtMs;
      const offlineMode = itemObj.offlineMode;
      // Validar formato de gateName si viene en el body, pero SIEMPRE usar auth.claims.gateName (AUD2-05)
      if (itemObj.gateName !== undefined && !parseGateName(itemObj.gateName)) {
        return staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `scans[${i}].gateName tiene formato inválido.`,
          false,
        );
      }
      const boundGateName = auth.claims.gateName;

      if (
        !isValidUuid(scanId) ||
        !isValidUuid(ticketId) ||
        !NONCE_B64URL_RE.test(qrNonce) ||
        typeof scannedAtMs !== "number" ||
        !Number.isSafeInteger(scannedAtMs) ||
        scannedAtMs < minAllowedScanTimestampMs ||
        scannedAtMs > auth.nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
        typeof offlineMode !== "boolean" ||
        (!offlineMode && Math.abs(auth.nowMs - scannedAtMs) > MAX_FUTURE_CLOCK_SKEW_MS)
      ) {
        return staffErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `scans[${i}] incumple el contrato de escaneo offline (UUID, nonce Base64URL o timestamp fuera de rango).`,
          false,
        );
      }

      if (qrPayload.length === 0) {
        return staffErrorResponse(
          c,
          422,
          "INVALID_QR_SIGNATURE",
          `scans[${i}] debe incluir qrPayload firmado con Ed25519 para demostrar posesión del boleto.`,
          false,
        );
      }

      const prevInBatch = seenInBatch.get(scanId);
      if (prevInBatch && (prevInBatch.ticketId !== ticketId || prevInBatch.qrNonce !== qrNonce)) {
        return staffErrorResponse(
          c,
          409,
          "SCAN_ID_COLLISION",
          `scans[${i}] reutiliza un scanId con boleto distinto.`,
          false,
        );
      }
      seenInBatch.set(scanId, { ticketId, qrNonce });

      parsedScans.push({
        scanId,
        ticketId,
        qrNonce,
        qrPayload,
        scannedAtMs,
        gateName: boundGateName,
        offlineMode,
      });
    }

    const eventRecord = store.getEvent(routeEventId);
    if (!eventRecord) {
      return staffErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    // AUD2-05: Verificar criptográficamente la firma Ed25519 de CADA qrPayload contra publicKeysByVersion ANTES de mutar estado
    const importedPublicKeys = new Map<number, CryptoKey>();
    for (const [verStr, spkiB64Url] of Object.entries(eventRecord.publicKeysByVersion)) {
      const ver = Number.parseInt(verStr, 10);
      if (!Number.isSafeInteger(ver) || ver < 1) continue;
      try {
        importedPublicKeys.set(ver, await importEd25519PublicKey(spkiB64Url));
      } catch {
        // Llave corrupta omitida; fallará fail-closed al verificar firma
      }
    }
    const expectedEventShortId = deriveEventShortId(routeEventId);

    for (let i = 0; i < parsedScans.length; i += 1) {
      const scan = parsedScans[i]!;
      const parsedPayload = parseTicketQrPayload(scan.qrPayload);
      if (!parsedPayload || parsedPayload.eventShortId !== expectedEventShortId) {
        return staffErrorResponse(
          c,
          422,
          "INVALID_QR_SIGNATURE",
          `scans[${i}].qrPayload no corresponde al formato o evento autorizado.`,
          false,
        );
      }
      const verified = await verifyTicketQr({
        payload: scan.qrPayload,
        expectedEventId: routeEventId,
        publicKeysByVersion: importedPublicKeys,
      });
      if (
        !verified.ok ||
        verified.ticketId !== scan.ticketId ||
        verified.nonceB64Url !== scan.qrNonce ||
        verified.eventShortId !== expectedEventShortId
      ) {
        return staffErrorResponse(
          c,
          422,
          "INVALID_QR_SIGNATURE",
          `scans[${i}].qrPayload falló la verificación criptográfica Ed25519.`,
          false,
        );
      }
    }

    // Pre-validación atómica de todo el lote contra SCAN_ID_COLLISION ANTES de mutar estado alguno
    for (const scan of parsedScans) {
      const existing = eventRecord.scanRecordsById.get(scan.scanId);
      if (
        existing &&
        (existing.deviceId !== auth.claims.sub ||
          existing.ticketId !== scan.ticketId ||
          existing.qrNonce !== scan.qrNonce)
      ) {
        return staffErrorResponse(
          c,
          409,
          "SCAN_ID_COLLISION",
          "scanId ya registrado previamente con otro dispositivo o boleto.",
          false,
        );
      }
    }

    const results: StaffScanSyncItemResultDto[] = [];
    let acceptedCount = 0;
    let conflictCount = 0;

    for (const scan of parsedScans) {
      const processed = store.processOfflineScan({
        eventId: routeEventId,
        scanId: scan.scanId,
        ticketId: scan.ticketId,
        qrNonce: scan.qrNonce,
        deviceId: auth.claims.sub, // Siempre desde el token HMAC verificado, jamás desde el body
        gateName: auth.claims.gateName, // Siempre vinculado al token HMAC verificado (AUD2-05)
        scannedAtMs: scan.scannedAtMs,
        offlineMode: scan.offlineMode,
        nowMs: auth.nowMs,
      });

      if (!processed.ok) {
        return staffErrorResponse(
          c,
          409,
          processed.code,
          "scanId ya registrado previamente con otro dispositivo o boleto.",
          false,
        );
      }

      if (processed.result.status === "ACCEPTED") {
        acceptedCount += 1;
        options.onTicketCheckedIn?.({
          eventId: routeEventId,
          ticketId: scan.ticketId,
          qrNonce: scan.qrNonce,
          scannedAtMs: scan.scannedAtMs,
          deviceId: auth.claims.sub,
          gateName: auth.claims.gateName,
        });
      }
      if (processed.result.status === "DUPLICATE_CONFLICT") conflictCount += 1;
      results.push(processed.result);
    }

    // AUD2-06: Paginación segura cuando >2,000 actualizaciones o revocaciones (jamás saltar secuencias)
    const MAX_SYNC_UPDATES_PER_RESPONSE = 2_000;
    const allServerUpdates: StaffServerTicketUpdateDto[] = [];
    for (const ticket of eventRecord.ticketsById.values()) {
      if (ticket.seq > sinceCursorNum) {
        allServerUpdates.push({
          ticketId: ticket.ticketId,
          qrNonce: ticket.qrNonce,
          status: ticket.status,
          checkedInAtMs: ticket.checkedInAtMs,
          checkedInDeviceId: ticket.checkedInDeviceId,
          checkedInGateName: ticket.checkedInGateName,
          checkedInScanId: ticket.checkedInScanId,
          seq: ticket.seq,
        });
      }
    }
    allServerUpdates.sort((a, b) => a.seq - b.seq);

    const allRevokedNonces: StaffManifestRevokedNonceDto[] = [];
    for (const rev of eventRecord.revokedNonces.values()) {
      if (rev.seq > sinceCursorNum) {
        allRevokedNonces.push({
          qrNonce: rev.qrNonce,
          reason: rev.reason,
          revokedAtMs: rev.revokedAtMs,
          seq: rev.seq,
        });
      }
    }
    allRevokedNonces.sort((a, b) => a.seq - b.seq);

    const updatesTruncated = allServerUpdates.length > MAX_SYNC_UPDATES_PER_RESPONSE;
    const revocationsTruncated = allRevokedNonces.length > MAX_SYNC_UPDATES_PER_RESPONSE;
    const hasMore = updatesTruncated || revocationsTruncated;

    let serverUpdates: readonly StaffServerTicketUpdateDto[];
    let revokedNonces: readonly StaffManifestRevokedNonceDto[];
    let nextCursorNum: number;

    if (hasMore) {
      const updatesCutoff = updatesTruncated
        ? allServerUpdates[MAX_SYNC_UPDATES_PER_RESPONSE - 1]!.seq
        : Number.POSITIVE_INFINITY;
      const revocationsCutoff = revocationsTruncated
        ? allRevokedNonces[MAX_SYNC_UPDATES_PER_RESPONSE - 1]!.seq
        : Number.POSITIVE_INFINITY;
      nextCursorNum = Math.min(updatesCutoff, revocationsCutoff);
      serverUpdates = allServerUpdates
        .slice(0, MAX_SYNC_UPDATES_PER_RESPONSE)
        .filter((item) => item.seq <= nextCursorNum);
      revokedNonces = allRevokedNonces
        .slice(0, MAX_SYNC_UPDATES_PER_RESPONSE)
        .filter((item) => item.seq <= nextCursorNum);
    } else {
      nextCursorNum = Math.max(sinceCursorNum, eventRecord.seq);
      serverUpdates = allServerUpdates;
      revokedNonces = allRevokedNonces;
    }

    emitSafeStaffAuditLog({
      event: "staff.scans.synced",
      outcome: "allow",
      requestId,
      eventId: routeEventId,
      deviceId: auth.claims.sub,
      gateName: auth.claims.gateName,
      staffCodeId: auth.claims.staffCodeId,
      batchSize: parsedScans.length,
      acceptedCount,
      conflictCount,
      timestamp: new Date(auth.nowMs).toISOString(),
    });

    const payload: StaffScansSyncResponseDto = {
      eventId: routeEventId,
      results,
      serverUpdates,
      revokedNonces,
      nextCursor: String(nextCursorNum),
      hasMore,
      serverTimeMs: auth.nowMs,
    };

    return c.json(payload, 200);
  });

  return router;
}
