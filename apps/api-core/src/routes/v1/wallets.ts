/**
 * F2-003 (🟡 Tier Amarillo) — API de Wallets Nativos y Apple PassKit Web Service Protocol (`apps/api-core`).
 *
 * Rutas (montadas bajo `/api/v1`):
 * - `GET  /api/v1/tickets/:ticketId/wallet/apple.pkpass`
 *     Descarga `.pkpass` firmado WebCrypto (`Content-Type: application/vnd.apple.pkpass`,
 *     `Content-Disposition: attachment; filename="eventos-now-....pkpass"`,
 *     `Cache-Control: private, no-store`, protegido contra IDOR mediante sesión + verificación de dueño).
 * - `GET  /api/v1/tickets/:ticketId/wallet/google`
 *     Devuelve `{ saveUrl, objectId, state }` con JWT firmado Google Wallet `EventTicketObject`
 *     (`Cache-Control: private, no-store`, anti-IDOR estricto).
 * - `POST /api/v1/wallets/apple/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber`
 *     Registra pushToken APNs del dispositivo (`Authorization: ApplePass <authToken>` en tiempo constante;
 *     `401` inválido, `201` nuevo registro, `200` ya registrado).
 * - `DELETE /api/v1/wallets/apple/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber`
 *     Desregistra el dispositivo (`401` inválido, `200` desregistrado, `404` no registrado).
 * - `GET  /api/v1/wallets/apple/v1/passes/:passTypeId/:serialNumber`
 *     Entrega pase actualizado (`401` inválido, `304` si sin cambios por `If-Modified-Since`/`If-None-Match`,
 *     `200` con `.pkpass` actualizado incluyendo `voided: true` si el boleto fue revocado).
 *
 * Autocontenido sin imports cross-app (ADR-002 `no-cross-app-imports`), 0 deps externas y 100% WebCrypto.
 */

import {
  decodeBase64UrlStrict,
  encodeBase64Url,
  isValidUuid,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  emitSafeAuditLog,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
  toArrayBufferCopy,
  utf8Encode,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import {
  authErrorResponse,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
} from "../../auth/types";

export const APPLE_PKPASS_CONTENT_TYPE = "application/vnd.apple.pkpass";
export const GOOGLE_WALLET_SAVE_PREFIX = "https://pay.google.com/gp/v/save/";
const DEFAULT_PASS_TYPE_ID = "pass.now.eventos.ticket";
const DEFAULT_TEAM_ID = "EVNT928374";
const DEFAULT_WEB_SERVICE_URL = "https://api.eventos.now/api/v1/wallets/apple";
const DEFAULT_GOOGLE_ISSUER_ID = "3388000000022299999";
const DEFAULT_GOOGLE_ISSUER_EMAIL = "wallets@eventos-now.iam.gserviceaccount.com";
const DEFAULT_GOOGLE_ORIGINS: readonly string[] = ["https://eventos.now"];

const PASS_TYPE_ID_RE = /^pass\.[a-zA-Z0-9][a-zA-Z0-9.-]{2,120}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const SERIAL_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const DEVICE_LIBRARY_ID_RE = /^[A-Za-z0-9._:-]{6,128}$/;
const APNS_PUSH_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const ISSUER_ID_RE = /^\d{10,24}$/;
const REGISTER_DEVICE_BODY_KEYS = new Set<string>(["pushToken"]);

// Token ficticio fijo para mantener trabajo constante cuando el serial no existe (anti-oracle)
const DUMMY_PASS_AUTH_TOKEN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MAX_STORED_TICKETS = 20_000;
export const MAX_REGISTRATIONS_PER_PASS = 16;
const MAX_STORED_REGISTRATIONS = 50_000;

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_20 = 20;

const TEXT_ENCODER = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    const byte = data[i] ?? 0;
    const lookup = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = lookup ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function computeAdler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.byteLength; i += 1) {
    a = (a + (data[i] ?? 0)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  chunk.set(TEXT_ENCODER.encode(type).subarray(0, 4), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, computeCrc32(chunk.subarray(4, 8 + data.byteLength)), false);
  return chunk;
}

const DEFAULT_ICON_PNG: Uint8Array = (() => {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, 1, false);
  ihdrView.setUint32(4, 1, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdr = makePngChunk("IHDR", ihdrData);
  const scanline = new Uint8Array([0x00, 0x00, 0xc8, 0x53]);
  const zlib = new Uint8Array(15);
  const zlibView = new DataView(zlib.buffer);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01;
  zlibView.setUint16(3, 4, true);
  zlibView.setUint16(5, ~4 & 0xffff, true);
  zlib.set(scanline, 7);
  zlibView.setUint32(11, computeAdler32(scanline), false);
  const idat = makePngChunk("IDAT", zlib);
  const iend = makePngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.byteLength + ihdr.byteLength + idat.byteLength + iend.byteLength);
  let pos = 0;
  out.set(sig, pos);
  pos += sig.byteLength;
  out.set(ihdr, pos);
  pos += ihdr.byteLength;
  out.set(idat, pos);
  pos += idat.byteLength;
  out.set(iend, pos);
  return out;
})();

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

function toDosDateTime(timestampMs: number): { readonly dosTime: number; readonly dosDate: number } {
  const date = new Date(timestampMs);
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    (Math.floor(date.getUTCSeconds() / 2) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0x0f) << 5) | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function packPkzipStore(
  entries: readonly { readonly name: string; readonly data: Uint8Array }[],
  timestampMs: number,
): Uint8Array<ArrayBuffer> {
  const { dosTime, dosDate } = toDosDateTime(timestampMs);
  const prepared: {
    readonly nameBytes: Uint8Array;
    readonly data: Uint8Array;
    readonly crc32: number;
    readonly localOffset: number;
  }[] = [];

  let localTotal = 0;
  let centralTotal = 0;
  for (const entry of entries) {
    const nameBytes = utf8Encode(entry.name);
    prepared.push({
      nameBytes,
      data: entry.data,
      crc32: computeCrc32(entry.data),
      localOffset: localTotal,
    });
    localTotal += 30 + nameBytes.byteLength + entry.data.byteLength;
    centralTotal += 46 + nameBytes.byteLength;
  }

  const out = new Uint8Array(new ArrayBuffer(localTotal + centralTotal + 22));
  const view = new DataView(out.buffer);
  let offset = 0;

  for (const item of prepared) {
    view.setUint32(offset, ZIP_LOCAL_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true);
    view.setUint16(offset + 6, ZIP_UTF8_FLAG, true);
    view.setUint16(offset + 8, ZIP_METHOD_STORE, true);
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc32, true);
    view.setUint32(offset + 18, item.data.byteLength, true);
    view.setUint32(offset + 22, item.data.byteLength, true);
    view.setUint16(offset + 26, item.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;
    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
    out.set(item.data, offset);
    offset += item.data.byteLength;
  }

  const cdStart = offset;
  for (const item of prepared) {
    view.setUint32(offset, ZIP_CENTRAL_DIR_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true);
    view.setUint16(offset + 6, ZIP_VERSION_20, true);
    view.setUint16(offset + 8, ZIP_UTF8_FLAG, true);
    view.setUint16(offset + 10, ZIP_METHOD_STORE, true);
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc32, true);
    view.setUint32(offset + 20, item.data.byteLength, true);
    view.setUint32(offset + 24, item.data.byteLength, true);
    view.setUint16(offset + 28, item.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true);
    view.setUint32(offset + 42, item.localOffset, true);
    offset += 46;
    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
  }

  view.setUint32(offset, ZIP_EOCD_SIG, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralTotal, true);
  view.setUint32(offset + 16, cdStart, true);
  view.setUint16(offset + 20, 0, true);
  return out;
}

type WalletTicketStatus =
  | "valid"
  | "checked_in"
  | "revoked"
  | "refunded"
  | "transferred"
  | "expired";

type GoogleWalletPassState = "ACTIVE" | "INACTIVE" | "EXPIRED";

interface WalletTicketRecord {
  readonly ticketId: string;
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly serialNumber: string;
  readonly passTypeIdentifier: string;
  readonly authenticationToken: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly venueAddress: string;
  readonly eventDateLabel: string;
  readonly startsAtIso: string;
  readonly endsAtIso: string | null;
  readonly holderName: string;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly qrPayload: string;
  status: WalletTicketStatus;
  updatedAtMs: number;
}

interface WalletTicketSeedInput {
  readonly ticketId: string;
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly serialNumber?: string | undefined;
  readonly passTypeIdentifier?: string | undefined;
  readonly authenticationToken?: string | undefined;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly venueAddress?: string | undefined;
  readonly eventDateLabel: string;
  readonly startsAtIso: string;
  readonly endsAtIso?: string | null | undefined;
  readonly holderName: string;
  readonly tierName: string;
  readonly seatLabel?: string | null | undefined;
  readonly qrPayload: string;
  readonly status?: WalletTicketStatus | undefined;
  readonly updatedAtMs?: number | undefined;
}

interface AppleDeviceRegistrationRecord {
  readonly deviceLibraryId: string;
  readonly passTypeIdentifier: string;
  readonly serialNumber: string;
  readonly pushToken: string;
  readonly registeredAtIso: string;
  readonly updatedAtIso: string;
}

export interface WalletsStore {
  upsertTicket(input: WalletTicketSeedInput): WalletTicketRecord;
  getTicketById(ticketId: string): WalletTicketRecord | null;
  getTicketByPassSerial(passTypeIdentifier: string, serialNumber: string): WalletTicketRecord | null;
  revokeTicket(
    ticketId: string,
    reason: "refund" | "event_cancelled" | "chargeback_dispute" | "transfer",
    nowMs?: number,
  ): {
    readonly ticket: WalletTicketRecord;
    readonly registeredPushTokens: readonly string[];
  } | null;
  registerAppleDevice(input: {
    readonly deviceLibraryId: string;
    readonly passTypeIdentifier: string;
    readonly serialNumber: string;
    readonly pushToken: string;
    readonly nowMs: number;
  }):
    | { readonly ok: true; readonly created: boolean; readonly registration: AppleDeviceRegistrationRecord }
    | { readonly ok: false; readonly reason: "PASS_DEVICE_LIMIT_EXCEEDED" | "GLOBAL_REGISTRATION_CAPACITY_EXCEEDED" };
  unregisterAppleDevice(input: {
    readonly deviceLibraryId: string;
    readonly passTypeIdentifier: string;
    readonly serialNumber: string;
  }): boolean;
  listDevicePushTokens(passTypeIdentifier: string, serialNumber: string): readonly string[];
}

interface WalletsStoreOptions {
  readonly maxRegistrationsPerPass?: number | undefined;
  readonly maxTotalRegistrations?: number | undefined;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createWalletsStore(options: WalletsStoreOptions = {}): WalletsStore {
  const maxPerPass = Math.max(
    1,
    Math.min(64, Math.trunc(options.maxRegistrationsPerPass ?? MAX_REGISTRATIONS_PER_PASS)),
  );
  const maxTotal = Math.max(
    maxPerPass,
    Math.min(100_000, Math.trunc(options.maxTotalRegistrations ?? MAX_STORED_REGISTRATIONS)),
  );

  const ticketsById = new Map<string, WalletTicketRecord>();
  const ticketIdByPassKey = new Map<string, string>();
  const registrationsByPass = new Map<string, Map<string, AppleDeviceRegistrationRecord>>();
  let totalRegistrationsCount = 0;

  const makePassKey = (passTypeIdentifier: string, serialNumber: string): string =>
    `${passTypeIdentifier}::${serialNumber}`;

  const listDevicePushTokens = (
    passTypeIdentifier: string,
    serialNumber: string,
  ): readonly string[] => {
    const passRegs = registrationsByPass.get(makePassKey(passTypeIdentifier, serialNumber));
    if (!passRegs) return [];
    const tokens: string[] = [];
    for (const reg of passRegs.values()) {
      tokens.push(reg.pushToken);
    }
    return tokens;
  };

  return {
    upsertTicket(input) {
      const existing = ticketsById.get(input.ticketId);
      const passTypeIdentifier = (input.passTypeIdentifier ?? existing?.passTypeIdentifier ?? DEFAULT_PASS_TYPE_ID).trim();
      const serialNumber = (input.serialNumber ?? existing?.serialNumber ?? input.ticketId).trim();
      const authenticationToken =
        input.authenticationToken ?? existing?.authenticationToken ?? randomBase64Url(32);

      const record: WalletTicketRecord = {
        ticketId: input.ticketId,
        orderId: input.orderId,
        orderCode: input.orderCode,
        eventId: input.eventId,
        organizationId: input.organizationId,
        ownerUserId: input.ownerUserId,
        serialNumber,
        passTypeIdentifier,
        authenticationToken,
        eventTitle: input.eventTitle,
        venueName: input.venueName,
        venueAddress: input.venueAddress ?? input.venueName,
        eventDateLabel: input.eventDateLabel,
        startsAtIso: input.startsAtIso,
        endsAtIso: input.endsAtIso ?? null,
        holderName: input.holderName,
        tierName: input.tierName,
        seatLabel: input.seatLabel ?? null,
        qrPayload: input.qrPayload,
        status: input.status ?? existing?.status ?? "valid",
        updatedAtMs: input.updatedAtMs ?? Date.now(),
      };

      setBounded(ticketsById, record.ticketId, record, MAX_STORED_TICKETS);
      setBounded(
        ticketIdByPassKey,
        makePassKey(record.passTypeIdentifier, record.serialNumber),
        record.ticketId,
        MAX_STORED_TICKETS,
      );
      return record;
    },

    getTicketById(ticketId) {
      return ticketsById.get(ticketId) ?? null;
    },

    getTicketByPassSerial(passTypeIdentifier, serialNumber) {
      const id = ticketIdByPassKey.get(makePassKey(passTypeIdentifier, serialNumber));
      return id ? (ticketsById.get(id) ?? null) : null;
    },

    revokeTicket(ticketId, reason, nowMs = Date.now()) {
      const ticket = ticketsById.get(ticketId);
      if (!ticket) return null;
      const nextStatus: WalletTicketStatus =
        reason === "transfer" ? "transferred" : reason === "refund" ? "refunded" : "revoked";
      ticket.status = nextStatus;
      // Garantiza avance mínimo de +1s para invalidación determinista de HTTP Last-Modified
      ticket.updatedAtMs = Math.max(ticket.updatedAtMs + 1_000, nowMs);
      return {
        ticket,
        registeredPushTokens: listDevicePushTokens(ticket.passTypeIdentifier, ticket.serialNumber),
      };
    },

    registerAppleDevice(input) {
      const passKey = makePassKey(input.passTypeIdentifier, input.serialNumber);
      let passRegs = registrationsByPass.get(passKey);
      const existing = passRegs?.get(input.deviceLibraryId);
      const nowIso = new Date(input.nowMs).toISOString();
      if (existing && passRegs) {
        const updated: AppleDeviceRegistrationRecord = {
          ...existing,
          pushToken: input.pushToken,
          updatedAtIso: nowIso,
        };
        passRegs.set(input.deviceLibraryId, updated);
        return { ok: true, created: false, registration: updated };
      }

      // Tope estricto por pase y global sin evicción cross-user (previene DoS de borrado de pushTokens ajenos)
      if (passRegs && passRegs.size >= maxPerPass) {
        return { ok: false, reason: "PASS_DEVICE_LIMIT_EXCEEDED" };
      }
      if (totalRegistrationsCount >= maxTotal) {
        return { ok: false, reason: "GLOBAL_REGISTRATION_CAPACITY_EXCEEDED" };
      }

      if (!passRegs) {
        passRegs = new Map<string, AppleDeviceRegistrationRecord>();
        registrationsByPass.set(passKey, passRegs);
      }
      const created: AppleDeviceRegistrationRecord = {
        deviceLibraryId: input.deviceLibraryId,
        passTypeIdentifier: input.passTypeIdentifier,
        serialNumber: input.serialNumber,
        pushToken: input.pushToken,
        registeredAtIso: nowIso,
        updatedAtIso: nowIso,
      };
      passRegs.set(input.deviceLibraryId, created);
      totalRegistrationsCount += 1;
      return { ok: true, created: true, registration: created };
    },

    unregisterAppleDevice(input) {
      const passKey = makePassKey(input.passTypeIdentifier, input.serialNumber);
      const passRegs = registrationsByPass.get(passKey);
      if (!passRegs) return false;
      const deleted = passRegs.delete(input.deviceLibraryId);
      if (deleted) {
        totalRegistrationsCount = Math.max(0, totalRegistrationsCount - 1);
        if (passRegs.size === 0) {
          registrationsByPass.delete(passKey);
        }
      }
      return deleted;
    },

    listDevicePushTokens,
  };
}

export interface WalletSigningMaterialOverride {
  readonly applePrivateKey?: CryptoKey | undefined;
  readonly appleTeamId?: string | undefined;
  readonly appleWebServiceUrl?: string | undefined;
  readonly googlePrivateKey?: CryptoKey | undefined;
  readonly googleIssuerId?: string | undefined;
  readonly googleIssuerEmail?: string | undefined;
  readonly googleOrigins?: readonly string[] | undefined;
}

export interface WalletsRoutesOptions {
  readonly authService: AuthService;
  readonly store?: WalletsStore | undefined;
  readonly signing?: WalletSigningMaterialOverride | undefined;
  readonly now?: (() => number) | undefined;
}

export interface GoogleWalletResponseDto {
  readonly saveUrl: string;
  readonly objectId: string;
  readonly state: GoogleWalletPassState;
}

function isTicketVoided(status: WalletTicketStatus): boolean {
  return status === "revoked" || status === "refunded" || status === "transferred";
}

function mapTicketStatusToGoogleState(status: WalletTicketStatus): GoogleWalletPassState {
  if (isTicketVoided(status)) return "INACTIVE";
  if (status === "expired") return "EXPIRED";
  return "ACTIVE";
}

function sanitizeFilenameSegment(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
  return clean.length > 0 ? clean : "ticket";
}

function setPrivateNoStoreHeaders(c: Context<AuthAppEnv>): void {
  c.header("Cache-Control", "private, no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

function walletError(
  c: Context<AuthAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
): Response {
  setPrivateNoStoreHeaders(c);
  return authErrorResponse(c, status, code, message, retryable);
}

async function computeDigestHex(
  algorithm: "SHA-1" | "SHA-256",
  bytes: Uint8Array,
): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest(algorithm, toArrayBufferCopy(bytes));
  return bytesToHexLower(new Uint8Array(buf));
}

async function buildSignedPkpassForTicket(input: {
  readonly ticket: WalletTicketRecord;
  readonly privateKey: CryptoKey;
  readonly teamIdentifier: string;
  readonly webServiceURL: string;
}): Promise<Uint8Array<ArrayBuffer>> {
  const { ticket } = input;
  const voided = isTicketVoided(ticket.status);

  const barcode = {
    format: "PKBarcodeFormatQR" as const,
    message: ticket.qrPayload,
    messageEncoding: "iso-8859-1" as const,
    altText: ticket.serialNumber,
  };

  const auxiliaryFields: { readonly key: string; readonly label: string; readonly value: string }[] = [
    { key: "holder", label: "TITULAR", value: ticket.holderName },
    ...(ticket.seatLabel
      ? [{ key: "seat", label: "ASIENTO / MESA", value: ticket.seatLabel }]
      : []),
    { key: "status", label: "ESTADO", value: voided ? "REVOCADO" : "ACTIVO" },
  ];

  const passJson = {
    formatVersion: 1 as const,
    passTypeIdentifier: ticket.passTypeIdentifier,
    teamIdentifier: input.teamIdentifier,
    serialNumber: ticket.serialNumber,
    organizationName: "eventos.now" as const,
    description: `Boleto ${ticket.eventTitle} · eventos.now`,
    authenticationToken: ticket.authenticationToken,
    webServiceURL: input.webServiceURL,
    backgroundColor: "rgb(7, 7, 8)" as const,
    foregroundColor: "rgb(255, 255, 255)" as const,
    labelColor: "rgb(0, 200, 83)" as const,
    relevantDate: ticket.startsAtIso,
    ...(voided ? { voided: true as const } : {}),
    barcode,
    barcodes: [barcode],
    eventTicket: {
      headerFields: [{ key: "date", label: "FECHA", value: ticket.eventDateLabel }],
      primaryFields: [{ key: "event", label: "EVENTO", value: ticket.eventTitle }],
      secondaryFields: [
        { key: "venue", label: "RECINTO", value: ticket.venueName },
        { key: "tier", label: "LOCALIDAD", value: ticket.tierName },
      ],
      auxiliaryFields,
      backFields: [
        { key: "orderCode", label: "CÓDIGO DE ORDEN", value: ticket.orderCode },
        { key: "serial", label: "FOLIO DEL BOLETO", value: ticket.serialNumber },
        ...(voided
          ? [
              {
                key: "revocationNotice",
                label: "AVISO DE REVOCACIÓN",
                value: "Este boleto fue revocado y ya no es válido en puerta.",
              },
            ]
          : []),
      ],
    },
  };

  const passBytes = utf8Encode(JSON.stringify(passJson));
  const [iconSha1, iconSha256, passSha1, passSha256] = await Promise.all([
    computeDigestHex("SHA-1", DEFAULT_ICON_PNG),
    computeDigestHex("SHA-256", DEFAULT_ICON_PNG),
    computeDigestHex("SHA-1", passBytes),
    computeDigestHex("SHA-256", passBytes),
  ]);

  const manifestObj = {
    "icon.png": { sha1: iconSha1, sha256: iconSha256 },
    "pass.json": { sha1: passSha1, sha256: passSha256 },
  };
  const manifestBytes = utf8Encode(JSON.stringify(manifestObj));

  const sigBuf = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    manifestBytes,
  );

  return packPkzipStore(
    [
      { name: "icon.png", data: DEFAULT_ICON_PNG },
      { name: "pass.json", data: passBytes },
      { name: "manifest.json", data: manifestBytes },
      { name: "signature", data: new Uint8Array(sigBuf) },
    ],
    ticket.updatedAtMs,
  );
}

async function buildGoogleWalletResponseForTicket(input: {
  readonly ticket: WalletTicketRecord;
  readonly privateKey: CryptoKey;
  readonly issuerId: string;
  readonly issuerEmail: string;
  readonly origins: readonly string[];
  readonly nowMs: number;
}): Promise<GoogleWalletResponseDto> {
  const { ticket } = input;
  const classSuffix = `evt_${ticket.eventId.replace(/-/g, "").slice(0, 20)}`;
  const objectSuffix = `tkt_${ticket.ticketId.replace(/-/g, "").slice(0, 24)}`;
  const classId = `${input.issuerId}.${classSuffix}`;
  const objectId = `${input.issuerId}.${objectSuffix}`;
  const state = mapTicketStatusToGoogleState(ticket.status);

  const eventTicketClass = {
    id: classId,
    issuerName: "eventos.now" as const,
    eventName: { defaultValue: { language: "es-MX", value: ticket.eventTitle } },
    venue: {
      name: { defaultValue: { language: "es-MX", value: ticket.venueName } },
      address: { defaultValue: { language: "es-MX", value: ticket.venueAddress } },
    },
    dateTime: {
      start: ticket.startsAtIso,
      ...(ticket.endsAtIso ? { end: ticket.endsAtIso } : {}),
    },
    reviewStatus: "UNDER_REVIEW" as const,
    hexBackgroundColor: "#070708",
  };

  const eventTicketObject = {
    id: objectId,
    classId,
    state,
    barcode: {
      type: "QR_CODE" as const,
      value: ticket.qrPayload,
      alternateText: ticket.serialNumber,
    },
    ticketHolderName: ticket.holderName,
    ticketNumber: ticket.serialNumber,
    ...(ticket.seatLabel
      ? { seatInfo: { seat: { defaultValue: { language: "es-MX", value: ticket.seatLabel } } } }
      : {}),
    ticketType: { defaultValue: { language: "es-MX", value: ticket.tierName } },
    reservationInfo: { confirmationCode: ticket.orderCode },
    hexBackgroundColor: "#070708",
  };

  const isRsa = input.privateKey.algorithm.name === "RSASSA-PKCS1-v1_5";
  const alg = isRsa ? "RS256" : "ES256";
  const headerB64 = encodeBase64Url(utf8Encode(JSON.stringify({ alg, typ: "JWT" })));
  const claimsB64 = encodeBase64Url(
    utf8Encode(
      JSON.stringify({
        iss: input.issuerEmail,
        aud: "google",
        typ: "savetowallet",
        iat: Math.floor(input.nowMs / 1000),
        origins: input.origins,
        payload: {
          eventTicketClasses: [eventTicketClass],
          eventTicketObjects: [eventTicketObject],
        },
      }),
    ),
  );

  const signingInput = `${headerB64}.${claimsB64}`;
  const sigBuf = await globalThis.crypto.subtle.sign(
    isRsa ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    utf8Encode(signingInput),
  );

  const jwt = `${signingInput}.${encodeBase64Url(new Uint8Array(sigBuf))}`;
  return {
    saveUrl: `${GOOGLE_WALLET_SAVE_PREFIX}${jwt}`,
    objectId,
    state,
  };
}

function parseApplePassAuthHeader(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  if (!headerValue.startsWith("ApplePass ")) return null;
  const token = headerValue.slice("ApplePass ".length);
  if (token.length < 16 || token.length > 128 || hasControlChars(token) || /\s/.test(token)) {
    return null;
  }
  return token;
}

async function computePassEtag(ticket: WalletTicketRecord): Promise<string> {
  const hash = await sha256Base64Url(
    `${ticket.passTypeIdentifier}:${ticket.serialNumber}:${ticket.status}:${ticket.qrPayload}:${ticket.updatedAtMs}`,
  );
  return `"${hash.slice(0, 24)}"`;
}

function isIfNoneMatchHit(headerValue: string | undefined, currentEtag: string): boolean {
  if (!headerValue) return false;
  const candidates = headerValue.split(",").map((part) => part.trim().replace(/^W\//, ""));
  return candidates.includes("*") || candidates.includes(currentEtag);
}

export function createWalletsRoutes(options: WalletsRoutesOptions): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const store = options.store ?? createWalletsStore();
  const nowFn = options.now ?? (() => Date.now());

  // Llaves efímeras CSPRNG solo para entornos development/test cuando no hay secreto configurado
  let devAppleKeyPromise: Promise<CryptoKey> | null = null;
  let devGoogleKeyPromise: Promise<CryptoKey> | null = null;

  const getDevEcdsaKey = (slot: "apple" | "google"): Promise<CryptoKey> => {
    const existing = slot === "apple" ? devAppleKeyPromise : devGoogleKeyPromise;
    if (existing) return existing;
    const created = globalThis.crypto.subtle
      .generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])
      .then((pair) => (pair as CryptoKeyPair).privateKey);
    if (slot === "apple") devAppleKeyPromise = created;
    else devGoogleKeyPromise = created;
    return created;
  };

  const resolveAppleSigningKey = async (env: Env | undefined): Promise<CryptoKey | null> => {
    if (options.signing?.applePrivateKey) return options.signing.applePrivateKey;
    const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    const isLocalDev = envName === "development" || envName === "test";
    const configured = readOptionalEnvValue(env, "APPLE_PKPASS_SIGNING_PRIVATE_KEY_B64URL");
    if (configured) {
      const bytes = decodeBase64UrlStrict(configured);
      if (!bytes || bytes.byteLength < 32) return null;
      try {
        return await globalThis.crypto.subtle.importKey(
          "pkcs8",
          toArrayBufferCopy(bytes),
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
      } catch {
        return null;
      }
    }
    return isLocalDev ? getDevEcdsaKey("apple") : null;
  };

  const resolveGoogleSigningKey = async (env: Env | undefined): Promise<CryptoKey | null> => {
    if (options.signing?.googlePrivateKey) return options.signing.googlePrivateKey;
    const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    const isLocalDev = envName === "development" || envName === "test";
    const configured = readOptionalEnvValue(env, "GOOGLE_WALLET_PRIVATE_KEY_B64URL");
    const algPref = readOptionalEnvValue(env, "GOOGLE_WALLET_JWT_ALG") === "RS256" ? "RS256" : "ES256";
    if (configured) {
      const bytes = decodeBase64UrlStrict(configured);
      if (!bytes || bytes.byteLength < 32) return null;
      try {
        return await globalThis.crypto.subtle.importKey(
          "pkcs8",
          toArrayBufferCopy(bytes),
          algPref === "RS256"
            ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
            : { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
      } catch {
        return null;
      }
    }
    return isLocalDev ? getDevEcdsaKey("google") : null;
  };

  const resolveApplePassMeta = (env: Env | undefined): {
    readonly teamId: string;
    readonly webServiceUrl: string;
  } => {
    const rawTeam =
      options.signing?.appleTeamId ?? readOptionalEnvValue(env, "APPLE_TEAM_ID") ?? DEFAULT_TEAM_ID;
    const teamId = TEAM_ID_RE.test(rawTeam) ? rawTeam : DEFAULT_TEAM_ID;
    const webServiceUrl =
      options.signing?.appleWebServiceUrl ??
      readOptionalEnvValue(env, "APPLE_WALLET_WEB_SERVICE_URL") ??
      DEFAULT_WEB_SERVICE_URL;
    return { teamId, webServiceUrl };
  };

  const resolveGoogleMeta = (env: Env | undefined): {
    readonly issuerId: string;
    readonly issuerEmail: string;
    readonly origins: readonly string[];
  } => {
    const rawIssuerId =
      options.signing?.googleIssuerId ??
      readOptionalEnvValue(env, "GOOGLE_WALLET_ISSUER_ID") ??
      DEFAULT_GOOGLE_ISSUER_ID;
    const issuerId = ISSUER_ID_RE.test(rawIssuerId) ? rawIssuerId : DEFAULT_GOOGLE_ISSUER_ID;
    const issuerEmail =
      options.signing?.googleIssuerEmail ??
      readOptionalEnvValue(env, "GOOGLE_WALLET_ISSUER_EMAIL") ??
      DEFAULT_GOOGLE_ISSUER_EMAIL;
    const origins = options.signing?.googleOrigins ?? DEFAULT_GOOGLE_ORIGINS;
    return { issuerId, issuerEmail, origins };
  };

  const authenticatePassKitRequest = async (
    c: Context<AuthAppEnv>,
    passTypeId: string,
    serialNumber: string,
  ): Promise<
    | { readonly ok: true; readonly ticket: WalletTicketRecord }
    | { readonly ok: false; readonly response: Response }
  > => {
    if (!PASS_TYPE_ID_RE.test(passTypeId) || !SERIAL_RE.test(serialNumber)) {
      return {
        ok: false,
        response: walletError(c, 401, "APPLE_PASS_UNAUTHORIZED", "Credenciales de pase inválidas.", false),
      };
    }

    const providedToken = parseApplePassAuthHeader(c.req.header("Authorization"));
    const ticket = store.getTicketByPassSerial(passTypeId, serialNumber);

    // Siempre ejecuta comparación en tiempo constante (anti-timing / anti-enumeración)
    const tokenMatches = await timingSafeEqualString(
      providedToken ?? "",
      ticket?.authenticationToken ?? DUMMY_PASS_AUTH_TOKEN,
    );

    if (!providedToken || !ticket || !tokenMatches) {
      emitSafeAuditLog({
        event: "wallets.apple_passkit.auth_denied",
        outcome: "deny",
        code: "APPLE_PASS_UNAUTHORIZED",
        requestId: c.get("requestId"),
        timestamp: new Date(nowFn()).toISOString(),
      });
      return {
        ok: false,
        response: walletError(
          c,
          401,
          "APPLE_PASS_UNAUTHORIZED",
          "Cabecera Authorization ApplePass ausente o inválida.",
          false,
        ),
      };
    }

    return { ok: true, ticket };
  };

  // 1. Descarga de boleto Apple Wallet (.pkpass) — Sesión dueño + anti-IDOR
  router.get("/tickets/:ticketId/wallet/apple.pkpass", async (c) => {
    const ticketId = c.req.param("ticketId");
    if (!isValidUuid(ticketId)) {
      return walletError(c, 400, "VALIDATION_ERROR", "ticketId UUID inválido.", false);
    }

    const auth = await options.authService.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return walletError(c, 401, "UNAUTHORIZED", "Debes iniciar sesión para descargar tu pase.", false);
    }

    const ticket = store.getTicketById(ticketId);
    if (!ticket) {
      return walletError(c, 404, "TICKET_NOT_FOUND", "Boleto no encontrado.", false);
    }

    if (ticket.ownerUserId !== auth.user.id) {
      emitSafeAuditLog({
        event: "wallets.apple_pkpass.idor_denied",
        outcome: "deny",
        code: "FORBIDDEN",
        requestId: c.get("requestId"),
        userId: auth.user.id,
        timestamp: new Date(nowFn()).toISOString(),
      });
      return walletError(c, 403, "FORBIDDEN", "No tienes permiso para acceder a este boleto.", false);
    }

    const signingKey = await resolveAppleSigningKey(c.env);
    if (!signingKey) {
      return walletError(
        c,
        503,
        "WALLET_SIGNING_NOT_CONFIGURED",
        "La firma criptográfica de Apple Wallet no está configurada.",
        true,
      );
    }

    const { teamId, webServiceUrl } = resolveApplePassMeta(c.env);
    const pkpassBytes = await buildSignedPkpassForTicket({
      ticket,
      privateKey: signingKey,
      teamIdentifier: teamId,
      webServiceURL: webServiceUrl,
    });

    const lastModifiedMs = Math.floor(ticket.updatedAtMs / 1_000) * 1_000;
    const etag = await computePassEtag(ticket);
    const safeSerial = sanitizeFilenameSegment(ticket.serialNumber);

    return new Response(pkpassBytes, {
      status: 200,
      headers: {
        "Content-Type": APPLE_PKPASS_CONTENT_TYPE,
        "Content-Disposition": `attachment; filename="eventos-now-${safeSerial}.pkpass"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Last-Modified": new Date(lastModifiedMs).toUTCString(),
        ETag: etag,
      },
    });
  });

  // 2. Generación de enlace Save to Google Wallet — Sesión dueño + anti-IDOR
  router.get("/tickets/:ticketId/wallet/google", async (c) => {
    const ticketId = c.req.param("ticketId");
    if (!isValidUuid(ticketId)) {
      return walletError(c, 400, "VALIDATION_ERROR", "ticketId UUID inválido.", false);
    }

    const auth = await options.authService.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return walletError(c, 401, "UNAUTHORIZED", "Debes iniciar sesión para abrir Google Wallet.", false);
    }

    const ticket = store.getTicketById(ticketId);
    if (!ticket) {
      return walletError(c, 404, "TICKET_NOT_FOUND", "Boleto no encontrado.", false);
    }

    if (ticket.ownerUserId !== auth.user.id) {
      emitSafeAuditLog({
        event: "wallets.google_wallet.idor_denied",
        outcome: "deny",
        code: "FORBIDDEN",
        requestId: c.get("requestId"),
        userId: auth.user.id,
        timestamp: new Date(nowFn()).toISOString(),
      });
      return walletError(c, 403, "FORBIDDEN", "No tienes permiso para acceder a este boleto.", false);
    }

    const signingKey = await resolveGoogleSigningKey(c.env);
    if (!signingKey) {
      return walletError(
        c,
        503,
        "WALLET_SIGNING_NOT_CONFIGURED",
        "La firma criptográfica de Google Wallet no está configurada.",
        true,
      );
    }

    const { issuerId, issuerEmail, origins } = resolveGoogleMeta(c.env);
    const payload = await buildGoogleWalletResponseForTicket({
      ticket,
      privateKey: signingKey,
      issuerId,
      issuerEmail,
      origins,
      nowMs: nowFn(),
    });

    setPrivateNoStoreHeaders(c);
    return c.json(payload, 200);
  });

  // 3. Apple PassKit Web Service: Registrar dispositivo para push updates
  router.post(
    "/wallets/apple/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber",
    async (c) => {
      const deviceLibraryId = c.req.param("deviceLibraryId");
      const passTypeId = c.req.param("passTypeId");
      const serialNumber = c.req.param("serialNumber");

      const authCheck = await authenticatePassKitRequest(c, passTypeId, serialNumber);
      if (!authCheck.ok) return authCheck.response;

      if (!DEVICE_LIBRARY_ID_RE.test(deviceLibraryId)) {
        return walletError(c, 400, "VALIDATION_ERROR", "deviceLibraryId inválido.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return walletError(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, REGISTER_DEVICE_BODY_KEYS);
      const pushToken = typeof body?.["pushToken"] === "string" ? body["pushToken"].trim() : "";
      if (!APNS_PUSH_TOKEN_RE.test(pushToken)) {
        return walletError(
          c,
          400,
          "VALIDATION_ERROR",
          "pushToken APNs inválido (se requiere hexadecimal de 64..200 caracteres).",
          false,
        );
      }

      const result = store.registerAppleDevice({
        deviceLibraryId,
        passTypeIdentifier: passTypeId,
        serialNumber,
        pushToken,
        nowMs: nowFn(),
      });

      if (!result.ok) {
        const isPassLimit = result.reason === "PASS_DEVICE_LIMIT_EXCEEDED";
        emitSafeAuditLog({
          event: "wallets.apple_passkit.registration_limit_exceeded",
          outcome: "deny",
          code: result.reason,
          requestId: c.get("requestId"),
          timestamp: new Date(nowFn()).toISOString(),
        });
        return walletError(
          c,
          429,
          result.reason,
          isPassLimit
            ? "Límite máximo de dispositivos registrados alcanzado para este pase."
            : "Capacidad máxima de registros de dispositivos alcanzada temporalmente.",
          !isPassLimit,
        );
      }

      setPrivateNoStoreHeaders(c);
      return c.json(
        {
          registered: true,
          serialNumber: result.registration.serialNumber,
          updatedAt: result.registration.updatedAtIso,
        },
        result.created ? 201 : 200,
      );
    },
  );

  // 4. Apple PassKit Web Service: Desregistrar dispositivo
  router.delete(
    "/wallets/apple/v1/devices/:deviceLibraryId/registrations/:passTypeId/:serialNumber",
    async (c) => {
      const deviceLibraryId = c.req.param("deviceLibraryId");
      const passTypeId = c.req.param("passTypeId");
      const serialNumber = c.req.param("serialNumber");

      const authCheck = await authenticatePassKitRequest(c, passTypeId, serialNumber);
      if (!authCheck.ok) return authCheck.response;

      if (!DEVICE_LIBRARY_ID_RE.test(deviceLibraryId)) {
        return walletError(c, 400, "VALIDATION_ERROR", "deviceLibraryId inválido.", false);
      }

      const removed = store.unregisterAppleDevice({
        deviceLibraryId,
        passTypeIdentifier: passTypeId,
        serialNumber,
      });

      if (!removed) {
        return walletError(
          c,
          404,
          "REGISTRATION_NOT_FOUND",
          "El dispositivo no estaba registrado para este pase.",
          false,
        );
      }

      setPrivateNoStoreHeaders(c);
      return c.json({ unregistered: true, serialNumber }, 200);
    },
  );

  // 5. Apple PassKit Web Service: Servir última versión del pase (`304` o `200` con `voided: true` si revocado)
  router.get("/wallets/apple/v1/passes/:passTypeId/:serialNumber", async (c) => {
    const passTypeId = c.req.param("passTypeId");
    const serialNumber = c.req.param("serialNumber");

    const authCheck = await authenticatePassKitRequest(c, passTypeId, serialNumber);
    if (!authCheck.ok) return authCheck.response;

    const { ticket } = authCheck;
    const lastModifiedMs = Math.floor(ticket.updatedAtMs / 1_000) * 1_000;
    const lastModifiedHeader = new Date(lastModifiedMs).toUTCString();
    const etag = await computePassEtag(ticket);

    const ifNoneMatch = c.req.header("If-None-Match");
    const ifModifiedSince = c.req.header("If-Modified-Since");
    const ifModifiedSinceMs = ifModifiedSince ? Date.parse(ifModifiedSince) : Number.NaN;

    if (
      isIfNoneMatchHit(ifNoneMatch, etag) ||
      (!ifNoneMatch && !Number.isNaN(ifModifiedSinceMs) && lastModifiedMs <= ifModifiedSinceMs)
    ) {
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Last-Modified": lastModifiedHeader,
          ETag: etag,
        },
      });
    }

    const signingKey = await resolveAppleSigningKey(c.env);
    if (!signingKey) {
      return walletError(
        c,
        503,
        "WALLET_SIGNING_NOT_CONFIGURED",
        "La firma criptográfica de Apple Wallet no está configurada.",
        true,
      );
    }

    const { teamId, webServiceUrl } = resolveApplePassMeta(c.env);
    const pkpassBytes = await buildSignedPkpassForTicket({
      ticket,
      privateKey: signingKey,
      teamIdentifier: teamId,
      webServiceURL: webServiceUrl,
    });

    return new Response(pkpassBytes, {
      status: 200,
      headers: {
        "Content-Type": APPLE_PKPASS_CONTENT_TYPE,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Last-Modified": lastModifiedHeader,
        ETag: etag,
      },
    });
  });

  return router;
}
