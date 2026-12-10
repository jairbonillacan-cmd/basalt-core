/**
 * F2-003 (🟡 Tier Amarillo) — Google Wallet `EventTicketClass` / `EventTicketObject` + Save JWT (RF-06, ADR-009).
 *
 * 100% WebCrypto nativo y 0 dependencias npm externas:
 * - Construye `EventTicketClass` y `EventTicketObject` conformes al esquema oficial de Google Wallet
 *   (`id: "${issuerId}.${objectSuffix}"`, `classId`, `state: "ACTIVE" | "INACTIVE" | "EXPIRED"`,
 *   `barcode: { type: "QR_CODE", value: qrPayload }`, `ticketHolderName`, `ticketNumber`,
 *   `seatInfo`, `hexBackgroundColor: "#070708"`).
 * - Firma JWT `"Save to Google Wallet"` (`RS256` RSASSA-PKCS1-v1_5 SHA-256 o `ES256` ECDSA P-256 SHA-256)
 *   produciendo URL canónica `https://pay.google.com/gp/v/save/<jwt>`.
 * - Exporta `validateGoogleWalletObjectSchema` y `verifyGoogleWalletJwt` (validando firma,
 *   anti-algorithm-confusion, `iss`, `aud: "google"`, `typ: "savetowallet"`, `origins` y esquema estricto).
 */

import { decodeBase64UrlStrict, encodeBase64Url } from "@eventos/ticketing-domain";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export const GOOGLE_WALLET_SAVE_URL_PREFIX = "https://pay.google.com/gp/v/save/";
export const GOOGLE_WALLET_HEX_BACKGROUND = "#070708";
export const GOOGLE_WALLET_ISSUER_NAME = "eventos.now";

const ISSUER_ID_RE = /^\d{10,24}$/;
const RESOURCE_SUFFIX_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FULL_RESOURCE_ID_RE = /^(\d{10,24})\.([A-Za-z0-9._-]{1,64})$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const VALID_STATES = new Set<GoogleWalletTicketState>(["ACTIVE", "INACTIVE", "EXPIRED"]);
const DEFAULT_ORIGINS: readonly string[] = ["https://eventos.now"];

type GoogleWalletTicketState = "ACTIVE" | "INACTIVE" | "EXPIRED";
export type GoogleWalletJwtAlgorithm = "RS256" | "ES256";

interface GoogleWalletLocalizedString {
  readonly defaultValue: {
    readonly language: string;
    readonly value: string;
  };
}

interface GoogleWalletSeatInfo {
  readonly seat?: GoogleWalletLocalizedString | undefined;
  readonly row?: GoogleWalletLocalizedString | undefined;
  readonly section?: GoogleWalletLocalizedString | undefined;
  readonly gate?: GoogleWalletLocalizedString | undefined;
}

interface GoogleWalletBarcode {
  readonly type: "QR_CODE";
  readonly value: string;
  readonly alternateText?: string | undefined;
}

export interface GoogleWalletEventTicketClass {
  readonly id: string;
  readonly issuerName: "eventos.now";
  readonly eventName: GoogleWalletLocalizedString;
  readonly venue: {
    readonly name: GoogleWalletLocalizedString;
    readonly address: GoogleWalletLocalizedString;
  };
  readonly dateTime: {
    readonly start: string;
    readonly end?: string | undefined;
  };
  readonly reviewStatus: "UNDER_REVIEW";
  readonly hexBackgroundColor: string;
}

export interface GoogleWalletEventTicketObject {
  readonly id: string;
  readonly classId: string;
  readonly state: GoogleWalletTicketState;
  readonly barcode: GoogleWalletBarcode;
  readonly ticketHolderName: string;
  readonly ticketNumber: string;
  readonly seatInfo?: GoogleWalletSeatInfo | undefined;
  readonly ticketType?: GoogleWalletLocalizedString | undefined;
  readonly reservationInfo?: { readonly confirmationCode: string } | undefined;
  readonly hexBackgroundColor: string;
}

interface GoogleWalletJwtHeader {
  readonly alg: GoogleWalletJwtAlgorithm;
  readonly typ: "JWT";
  readonly kid?: string | undefined;
}

interface GoogleWalletJwtClaims {
  readonly iss: string;
  readonly aud: "google";
  readonly typ: "savetowallet";
  readonly iat: number;
  readonly origins: readonly string[];
  readonly payload: {
    readonly eventTicketClasses?: readonly GoogleWalletEventTicketClass[] | undefined;
    readonly eventTicketObjects: readonly GoogleWalletEventTicketObject[];
  };
}

export interface GoogleWalletEventClassInput {
  readonly issuerId: string;
  readonly classSuffix: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly venueAddress: string;
  readonly startsAtIso: string;
  readonly endsAtIso?: string | undefined;
  readonly hexBackgroundColor?: string | undefined;
}

export interface GoogleWalletTicketObjectInput {
  readonly issuerId: string;
  readonly classSuffix: string;
  readonly objectSuffix: string;
  readonly state: GoogleWalletTicketState;
  readonly qrPayload: string;
  readonly ticketHolderName: string;
  readonly ticketNumber: string;
  readonly tierName?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly seat?: string | null | undefined;
  readonly row?: string | null | undefined;
  readonly section?: string | null | undefined;
  readonly gate?: string | null | undefined;
  readonly hexBackgroundColor?: string | undefined;
}

export interface GoogleWalletSigningKeyPair {
  readonly algorithm: GoogleWalletJwtAlgorithm;
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly privateKeyPkcs8B64Url: string;
  readonly publicKeySpkiB64Url: string;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function toArrayBufferCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function utf8Encode(value: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferCopy(TEXT_ENCODER.encode(value));
}

function utf8DecodeStrict(bytes: Uint8Array): string | null {
  try {
    return TEXT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function localized(value: string, language = "es-MX"): GoogleWalletLocalizedString {
  return { defaultValue: { language, value } };
}

function validateSafeText(value: string, label: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || hasControlChars(trimmed)) {
    throw new RangeError(`Campo '${label}' inválido para Google Wallet.`);
  }
  return trimmed;
}

function validateIssuerAndSuffix(issuerId: string, suffix: string, label: string): string {
  const cleanIssuer = issuerId.trim();
  const cleanSuffix = suffix.trim();
  if (!ISSUER_ID_RE.test(cleanIssuer)) {
    throw new RangeError("issuerId inválido para Google Wallet (debe ser numérico 10..24 dígitos).");
  }
  if (!RESOURCE_SUFFIX_RE.test(cleanSuffix)) {
    throw new RangeError(`Sufijo '${label}' inválido para recurso Google Wallet.`);
  }
  return `${cleanIssuer}.${cleanSuffix}`;
}

function validateOriginUrl(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const isLocalDev = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalDev)) {
    return null;
  }
  if (parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0) {
    return null;
  }
  return parsed.origin;
}

export async function generateGoogleWalletKeyPair(
  algorithm: GoogleWalletJwtAlgorithm = "ES256",
): Promise<GoogleWalletSigningKeyPair> {
  const genAlgo: RsaHashedKeyGenParams | EcKeyGenParams =
    algorithm === "RS256"
      ? {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
          hash: "SHA-256",
        }
      : {
          name: "ECDSA",
          namedCurve: "P-256",
        };

  const pair = (await globalThis.crypto.subtle.generateKey(genAlgo, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;

  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));

  return {
    algorithm,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateKeyPkcs8B64Url: encodeBase64Url(pkcs8),
    publicKeySpkiB64Url: encodeBase64Url(spki),
  };
}

export async function importGoogleWalletPrivateKey(
  pkcs8B64Url: string,
  algorithm: GoogleWalletJwtAlgorithm,
): Promise<CryptoKey> {
  const bytes = decodeBase64UrlStrict(pkcs8B64Url);
  if (!bytes || bytes.byteLength < 32) {
    throw new RangeError("Llave privada PKCS#8 Base64URL inválida para Google Wallet.");
  }
  const importAlgo: RsaHashedImportParams | EcKeyImportParams =
    algorithm === "RS256"
      ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      : { name: "ECDSA", namedCurve: "P-256" };
  return globalThis.crypto.subtle.importKey("pkcs8", toArrayBufferCopy(bytes), importAlgo, false, [
    "sign",
  ]);
}

export async function importGoogleWalletPublicKey(
  spkiB64Url: string,
  algorithm: GoogleWalletJwtAlgorithm,
): Promise<CryptoKey> {
  const bytes = decodeBase64UrlStrict(spkiB64Url);
  if (!bytes || bytes.byteLength < 32) {
    throw new RangeError("Llave pública SPKI Base64URL inválida para Google Wallet.");
  }
  const importAlgo: RsaHashedImportParams | EcKeyImportParams =
    algorithm === "RS256"
      ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      : { name: "ECDSA", namedCurve: "P-256" };
  return globalThis.crypto.subtle.importKey("spki", toArrayBufferCopy(bytes), importAlgo, false, [
    "verify",
  ]);
}

export function buildGoogleWalletEventTicketClass(
  input: GoogleWalletEventClassInput,
): GoogleWalletEventTicketClass {
  const id = validateIssuerAndSuffix(input.issuerId, input.classSuffix, "classSuffix");
  const eventTitle = validateSafeText(input.eventTitle, "eventTitle", 160);
  const venueName = validateSafeText(input.venueName, "venueName", 160);
  const venueAddress = validateSafeText(input.venueAddress, "venueAddress", 200);

  if (Number.isNaN(Date.parse(input.startsAtIso))) {
    throw new RangeError("startsAtIso inválido para EventTicketClass.");
  }
  const start = new Date(Date.parse(input.startsAtIso)).toISOString();

  let end: string | undefined;
  if (input.endsAtIso !== undefined) {
    if (Number.isNaN(Date.parse(input.endsAtIso))) {
      throw new RangeError("endsAtIso inválido para EventTicketClass.");
    }
    end = new Date(Date.parse(input.endsAtIso)).toISOString();
  }

  const hexBackgroundColor = (input.hexBackgroundColor ?? GOOGLE_WALLET_HEX_BACKGROUND).trim();
  if (!HEX_COLOR_RE.test(hexBackgroundColor)) {
    throw new RangeError("hexBackgroundColor inválido para EventTicketClass.");
  }

  return {
    id,
    issuerName: GOOGLE_WALLET_ISSUER_NAME,
    eventName: localized(eventTitle),
    venue: {
      name: localized(venueName),
      address: localized(venueAddress),
    },
    dateTime: {
      start,
      ...(end !== undefined ? { end } : {}),
    },
    reviewStatus: "UNDER_REVIEW",
    hexBackgroundColor,
  };
}

export function buildGoogleWalletEventTicketObject(
  input: GoogleWalletTicketObjectInput,
): GoogleWalletEventTicketObject {
  const id = validateIssuerAndSuffix(input.issuerId, input.objectSuffix, "objectSuffix");
  const classId = validateIssuerAndSuffix(input.issuerId, input.classSuffix, "classSuffix");
  if (!VALID_STATES.has(input.state)) {
    throw new RangeError(`Estado de EventTicketObject inválido: '${String(input.state)}'.`);
  }

  const qrPayload = validateSafeText(input.qrPayload, "qrPayload", 512);
  const ticketHolderName = validateSafeText(input.ticketHolderName, "ticketHolderName", 120);
  const ticketNumber = validateSafeText(input.ticketNumber, "ticketNumber", 64);
  const hexBackgroundColor = (input.hexBackgroundColor ?? GOOGLE_WALLET_HEX_BACKGROUND).trim();
  if (!HEX_COLOR_RE.test(hexBackgroundColor)) {
    throw new RangeError("hexBackgroundColor inválido para EventTicketObject.");
  }

  const cleanOpt = (val: string | null | undefined, maxLen: number): string | undefined => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    if (trimmed.length === 0 || trimmed.length > maxLen || hasControlChars(trimmed)) return undefined;
    return trimmed;
  };

  const seat = cleanOpt(input.seat, 48);
  const row = cleanOpt(input.row, 32);
  const section = cleanOpt(input.section, 64);
  const gate = cleanOpt(input.gate, 48);

  const seatInfo: GoogleWalletSeatInfo | undefined =
    seat || row || section || gate
      ? {
          ...(seat ? { seat: localized(seat) } : {}),
          ...(row ? { row: localized(row) } : {}),
          ...(section ? { section: localized(section) } : {}),
          ...(gate ? { gate: localized(gate) } : {}),
        }
      : undefined;

  const tierName = cleanOpt(input.tierName, 100);
  const orderCode = cleanOpt(input.orderCode, 48);

  return {
    id,
    classId,
    state: input.state,
    barcode: {
      type: "QR_CODE",
      value: qrPayload,
      alternateText: ticketNumber,
    },
    ticketHolderName,
    ticketNumber,
    ...(seatInfo ? { seatInfo } : {}),
    ...(tierName ? { ticketType: localized(tierName) } : {}),
    ...(orderCode ? { reservationInfo: { confirmationCode: orderCode } } : {}),
    hexBackgroundColor,
  };
}

function isValidLocalizedString(value: unknown): value is GoogleWalletLocalizedString {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const defVal: unknown = Reflect.get(value, "defaultValue");
  if (!defVal || typeof defVal !== "object" || Array.isArray(defVal)) return false;
  const language: unknown = Reflect.get(defVal, "language");
  const text: unknown = Reflect.get(defVal, "value");
  return (
    typeof language === "string" &&
    language.trim().length >= 2 &&
    language.trim().length <= 16 &&
    !hasControlChars(language) &&
    typeof text === "string" &&
    text.trim().length > 0 &&
    text.trim().length <= 200 &&
    !hasControlChars(text)
  );
}

export type GoogleWalletSchemaValidationResult =
  | {
      readonly valid: true;
      readonly object: GoogleWalletEventTicketObject;
    }
  | {
      readonly valid: false;
      readonly errors: readonly string[];
    };

/**
 * Valida estrictamente que un objeto cumpla el esquema oficial `EventTicketObject` de Google Wallet.
 */
export function validateGoogleWalletObjectSchema(input: unknown): GoogleWalletSchemaValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, errors: ["EventTicketObject debe ser un objeto JSON plano."] };
  }

  const errors: string[] = [];

  const id: unknown = Reflect.get(input, "id");
  const classId: unknown = Reflect.get(input, "classId");
  const state: unknown = Reflect.get(input, "state");
  const barcode: unknown = Reflect.get(input, "barcode");
  const ticketHolderName: unknown = Reflect.get(input, "ticketHolderName");
  const ticketNumber: unknown = Reflect.get(input, "ticketNumber");
  const seatInfo: unknown = Reflect.get(input, "seatInfo");
  const hexBackgroundColor: unknown = Reflect.get(input, "hexBackgroundColor");

  const idMatch = typeof id === "string" ? FULL_RESOURCE_ID_RE.exec(id) : null;
  if (!idMatch) {
    errors.push("id debe cumplir el formato '${issuerId}.${objectSuffix}'.");
  }

  const classMatch = typeof classId === "string" ? FULL_RESOURCE_ID_RE.exec(classId) : null;
  if (!classMatch) {
    errors.push("classId debe cumplir el formato '${issuerId}.${classSuffix}'.");
  }

  if (idMatch && classMatch && idMatch[1] !== classMatch[1]) {
    errors.push("id y classId deben pertenecer al mismo issuerId.");
  }

  if (typeof state !== "string" || !VALID_STATES.has(state as GoogleWalletTicketState)) {
    errors.push("state debe ser 'ACTIVE', 'INACTIVE' o 'EXPIRED'.");
  }

  if (!barcode || typeof barcode !== "object" || Array.isArray(barcode)) {
    errors.push("barcode es obligatorio.");
  } else {
    const bcType: unknown = Reflect.get(barcode, "type");
    const bcVal: unknown = Reflect.get(barcode, "value");
    if (bcType !== "QR_CODE") {
      errors.push("barcode.type debe ser 'QR_CODE'.");
    }
    if (
      typeof bcVal !== "string" ||
      bcVal.trim().length === 0 ||
      bcVal.length > 512 ||
      hasControlChars(bcVal)
    ) {
      errors.push("barcode.value debe contener el payload QR no vacío sin caracteres de control.");
    }
  }

  if (
    typeof ticketHolderName !== "string" ||
    ticketHolderName.trim().length === 0 ||
    ticketHolderName.length > 120 ||
    hasControlChars(ticketHolderName)
  ) {
    errors.push("ticketHolderName es obligatorio (1..120 caracteres).");
  }

  if (
    typeof ticketNumber !== "string" ||
    ticketNumber.trim().length === 0 ||
    ticketNumber.length > 64 ||
    hasControlChars(ticketNumber)
  ) {
    errors.push("ticketNumber es obligatorio (1..64 caracteres).");
  }

  if (typeof hexBackgroundColor !== "string" || !HEX_COLOR_RE.test(hexBackgroundColor)) {
    errors.push("hexBackgroundColor debe ser un color hexadecimal #RRGGBB válido.");
  }

  if (seatInfo !== undefined) {
    if (!seatInfo || typeof seatInfo !== "object" || Array.isArray(seatInfo)) {
      errors.push("seatInfo debe ser un objeto EventSeat válido.");
    } else {
      for (const field of ["seat", "row", "section", "gate"] as const) {
        const fieldVal: unknown = Reflect.get(seatInfo, field);
        if (fieldVal !== undefined && !isValidLocalizedString(fieldVal)) {
          errors.push(`seatInfo.${field} debe ser un LocalizedString válido.`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    object: input as GoogleWalletEventTicketObject,
  };
}

function resolveKeyAlgorithm(key: CryptoKey): GoogleWalletJwtAlgorithm {
  if (key.algorithm.name === "RSASSA-PKCS1-v1_5") return "RS256";
  if (key.algorithm.name === "ECDSA") return "ES256";
  throw new RangeError(`Algoritmo de llave no soportado para Google Wallet JWT: ${key.algorithm.name}`);
}

export interface CreateGoogleWalletSaveJwtInput {
  readonly issuerEmail: string;
  readonly origins?: readonly string[] | undefined;
  readonly eventTicketClass?: GoogleWalletEventTicketClass | undefined;
  readonly eventTicketObject: GoogleWalletEventTicketObject;
  readonly privateKey: CryptoKey;
  readonly keyId?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface SignedGoogleWalletSaveLink {
  readonly jwt: string;
  readonly saveUrl: string;
  readonly objectId: string;
  readonly classId: string;
  readonly state: GoogleWalletTicketState;
  readonly algorithm: GoogleWalletJwtAlgorithm;
  readonly claims: GoogleWalletJwtClaims;
}

export async function createGoogleWalletSaveJwt(
  input: CreateGoogleWalletSaveJwtInput,
): Promise<SignedGoogleWalletSaveLink> {
  const issuerEmail = input.issuerEmail.trim();
  if (issuerEmail.length === 0 || issuerEmail.length > 254 || !STRICT_EMAIL_RE.test(issuerEmail)) {
    throw new RangeError("issuerEmail de service account Google Wallet inválido.");
  }

  const schemaCheck = validateGoogleWalletObjectSchema(input.eventTicketObject);
  if (!schemaCheck.valid) {
    throw new RangeError(`EventTicketObject inválido: ${schemaCheck.errors.join("; ")}`);
  }

  const rawOrigins = input.origins && input.origins.length > 0 ? input.origins : DEFAULT_ORIGINS;
  const normalizedOrigins: string[] = [];
  for (const rawOrigin of rawOrigins) {
    const clean = validateOriginUrl(rawOrigin);
    if (!clean) {
      throw new RangeError(`Origen inválido para Google Wallet JWT: '${rawOrigin}'.`);
    }
    if (!normalizedOrigins.includes(clean)) {
      normalizedOrigins.push(clean);
    }
  }

  const algorithm = resolveKeyAlgorithm(input.privateKey);
  const header: GoogleWalletJwtHeader = {
    alg: algorithm,
    typ: "JWT",
    ...(input.keyId && !hasControlChars(input.keyId) ? { kid: input.keyId.trim() } : {}),
  };

  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const claims: GoogleWalletJwtClaims = {
    iss: issuerEmail,
    aud: "google",
    typ: "savetowallet",
    iat: nowSeconds,
    origins: normalizedOrigins,
    payload: {
      ...(input.eventTicketClass ? { eventTicketClasses: [input.eventTicketClass] } : {}),
      eventTicketObjects: [schemaCheck.object],
    },
  };

  const headerB64 = encodeBase64Url(utf8Encode(JSON.stringify(header)));
  const payloadB64 = encodeBase64Url(utf8Encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const signAlgo: AlgorithmIdentifier | EcdsaParams =
    algorithm === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
  const sigBuf = await globalThis.crypto.subtle.sign(
    signAlgo,
    input.privateKey,
    utf8Encode(signingInput),
  );
  const sigB64 = encodeBase64Url(new Uint8Array(sigBuf));
  const jwt = `${signingInput}.${sigB64}`;

  return {
    jwt,
    saveUrl: `${GOOGLE_WALLET_SAVE_URL_PREFIX}${jwt}`,
    objectId: schemaCheck.object.id,
    classId: schemaCheck.object.classId,
    state: schemaCheck.object.state,
    algorithm,
    claims,
  };
}

export interface VerifyGoogleWalletJwtOptions {
  readonly expectedIssuer?: string | undefined;
  readonly requiredOrigin?: string | undefined;
  readonly maxAgeSeconds?: number | undefined;
  readonly nowMs?: number | undefined;
}

export type VerifyGoogleWalletJwtResult =
  | {
      readonly ok: true;
      readonly header: GoogleWalletJwtHeader;
      readonly claims: GoogleWalletJwtClaims;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "malformed_jwt"
        | "algorithm_mismatch"
        | "invalid_signature"
        | "invalid_claims"
        | "invalid_object_schema";
      readonly errors: readonly string[];
    };

/**
 * Verifica criptográficamente un JWT (o URL completa `https://pay.google.com/gp/v/save/<jwt>`)
 * de Google Wallet: firma WebCrypto (`RS256`/`ES256`), anti-algorithm-confusion, `iss`, `aud`,
 * `typ: "savetowallet"`, `origins` y esquema estricto de todos los `EventTicketObject`.
 */
export async function verifyGoogleWalletJwt(
  jwtOrSaveUrl: string,
  publicKey: CryptoKey,
  options: VerifyGoogleWalletJwtOptions = {},
): Promise<VerifyGoogleWalletJwtResult> {
  const raw = jwtOrSaveUrl.trim();
  const jwt = raw.startsWith(GOOGLE_WALLET_SAVE_URL_PREFIX)
    ? raw.slice(GOOGLE_WALLET_SAVE_URL_PREFIX.length)
    : raw;

  const parts = jwt.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { ok: false, reason: "malformed_jwt", errors: ["El JWT debe tener exactamente 3 segmentos."] };
  }

  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const headerBytes = decodeBase64UrlStrict(headerB64);
  const payloadBytes = decodeBase64UrlStrict(payloadB64);
  const sigBytes = decodeBase64UrlStrict(sigB64);
  if (!headerBytes || !payloadBytes || !sigBytes) {
    return { ok: false, reason: "malformed_jwt", errors: ["Segmentos Base64URL no canónicos."] };
  }

  const headerText = utf8DecodeStrict(headerBytes);
  const payloadText = utf8DecodeStrict(payloadBytes);
  if (!headerText || !payloadText) {
    return { ok: false, reason: "malformed_jwt", errors: ["Header o payload no es UTF-8 válido."] };
  }

  let parsedHeader: unknown;
  let parsedPayload: unknown;
  try {
    parsedHeader = JSON.parse(headerText);
    parsedPayload = JSON.parse(payloadText);
  } catch {
    return { ok: false, reason: "malformed_jwt", errors: ["Header o payload JSON malformado."] };
  }

  if (!parsedHeader || typeof parsedHeader !== "object" || Array.isArray(parsedHeader)) {
    return { ok: false, reason: "malformed_jwt", errors: ["Header JWT inválido."] };
  }

  const alg: unknown = Reflect.get(parsedHeader, "alg");
  const headerTyp: unknown = Reflect.get(parsedHeader, "typ");
  if ((alg !== "RS256" && alg !== "ES256") || headerTyp !== "JWT") {
    return {
      ok: false,
      reason: "algorithm_mismatch",
      errors: ["alg debe ser RS256 o ES256 y typ debe ser JWT."],
    };
  }

  const expectedKeyAlg = resolveKeyAlgorithm(publicKey);
  if (alg !== expectedKeyAlg) {
    return {
      ok: false,
      reason: "algorithm_mismatch",
      errors: [`Algoritmo del header (${alg}) no coincide con la llave pública (${expectedKeyAlg}).`],
    };
  }

  const verifyAlgo: AlgorithmIdentifier | EcdsaParams =
    alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
  let signatureValid: boolean;
  try {
    signatureValid = await globalThis.crypto.subtle.verify(
      verifyAlgo,
      publicKey,
      toArrayBufferCopy(sigBytes),
      utf8Encode(`${headerB64}.${payloadB64}`),
    );
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return { ok: false, reason: "invalid_signature", errors: ["Firma JWT inválida."] };
  }

  if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
    return { ok: false, reason: "invalid_claims", errors: ["Payload JWT debe ser un objeto."] };
  }

  const claimErrors: string[] = [];
  const iss: unknown = Reflect.get(parsedPayload, "iss");
  const aud: unknown = Reflect.get(parsedPayload, "aud");
  const typ: unknown = Reflect.get(parsedPayload, "typ");
  const iat: unknown = Reflect.get(parsedPayload, "iat");
  const origins: unknown = Reflect.get(parsedPayload, "origins");
  const payloadObj: unknown = Reflect.get(parsedPayload, "payload");

  if (typeof iss !== "string" || !STRICT_EMAIL_RE.test(iss)) {
    claimErrors.push("Claim iss debe ser un correo de service account válido.");
  } else if (options.expectedIssuer && iss !== options.expectedIssuer) {
    claimErrors.push("Claim iss no coincide con el emisor esperado.");
  }

  if (aud !== "google") {
    claimErrors.push("Claim aud debe ser exactamente 'google'.");
  }
  if (typ !== "savetowallet") {
    claimErrors.push("Claim typ debe ser exactamente 'savetowallet'.");
  }

  if (typeof iat !== "number" || !Number.isSafeInteger(iat) || iat <= 0) {
    claimErrors.push("Claim iat debe ser un entero Unix válido.");
  } else if (options.maxAgeSeconds !== undefined) {
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    if (nowSec - iat > options.maxAgeSeconds || iat - nowSec > 300) {
      claimErrors.push("Claim iat fuera de la ventana temporal permitida.");
    }
  }

  const validOrigins: string[] = [];
  if (!Array.isArray(origins) || origins.length === 0) {
    claimErrors.push("Claim origins debe ser una lista no vacía de orígenes HTTPS.");
  } else {
    for (const entry of origins) {
      const clean = typeof entry === "string" ? validateOriginUrl(entry) : null;
      if (!clean) {
        claimErrors.push("Claim origins contiene un origen inválido.");
        break;
      }
      validOrigins.push(clean);
    }
    if (options.requiredOrigin && !validOrigins.includes(options.requiredOrigin)) {
      claimErrors.push(`Claim origins no incluye el origen requerido '${options.requiredOrigin}'.`);
    }
  }

  if (claimErrors.length > 0) {
    return { ok: false, reason: "invalid_claims", errors: claimErrors };
  }

  if (!payloadObj || typeof payloadObj !== "object" || Array.isArray(payloadObj)) {
    return {
      ok: false,
      reason: "invalid_object_schema",
      errors: ["payload.eventTicketObjects es obligatorio."],
    };
  }

  const ticketObjects: unknown = Reflect.get(payloadObj, "eventTicketObjects");
  if (!Array.isArray(ticketObjects) || ticketObjects.length === 0) {
    return {
      ok: false,
      reason: "invalid_object_schema",
      errors: ["payload.eventTicketObjects debe contener al menos 1 EventTicketObject."],
    };
  }

  const schemaErrors: string[] = [];
  for (let i = 0; i < ticketObjects.length; i += 1) {
    const res = validateGoogleWalletObjectSchema(ticketObjects[i]);
    if (!res.valid) {
      schemaErrors.push(...res.errors.map((e) => `eventTicketObjects[${i}]: ${e}`));
    }
  }

  if (schemaErrors.length > 0) {
    return { ok: false, reason: "invalid_object_schema", errors: schemaErrors };
  }

  return {
    ok: true,
    header: parsedHeader as GoogleWalletJwtHeader,
    claims: parsedPayload as GoogleWalletJwtClaims,
  };
}
