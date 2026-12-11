/**
 * Criptografía asimétrica Ed25519 v1 para boletos QR offline-first (<3ms).
 * Formato canónico (security-and-compliance.md §2.1):
 *   v1.<ticket_id_b64url>.<event_short_id>.<key_ver>.<nonce_b64url>.<sig_b64url>
 * 100% WebCrypto estándar (compatible con workerd, Node 22+, Browsers y Expo).
 */

import { bytesToUuid, uuidToBytes } from "./ids";

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  B64URL_LOOKUP[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const TEXT_ENCODER = new TextEncoder();

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;

    out += B64URL_ALPHABET[b0 >>> 2];
    out += B64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)];
    if (has1) out += B64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)];
    if (has2) out += B64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/**
 * Decodificador Base64URL estricto y canónico: rechaza padding '=', caracteres fuera de alfabeto,
 * longitudes imposibles (len % 4 === 1) y bits residuales no nulos (previene maleabilidad de payloads).
 */
export function decodeBase64UrlStrict(input: string): Uint8Array | null {
  const len = input.length;
  if (len === 0 || len % 4 === 1) return null;

  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const has2 = i + 2 < len;
    const has3 = i + 3 < len;
    const c2 = has2 ? input.charCodeAt(i + 2) : 0;
    const c3 = has3 ? input.charCodeAt(i + 3) : 0;

    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64URL_LOOKUP[c0]!;
    const v1 = B64URL_LOOKUP[c1]!;
    const v2 = has2 ? B64URL_LOOKUP[c2]! : 0;
    const v3 = has3 ? B64URL_LOOKUP[c3]! : 0;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;

    // Rechazar bits residuales no canónicos en el último bloque
    if (!has2 && (v1 & 0x0f) !== 0) return null;
    if (has2 && !has3 && (v2 & 0x03) !== 0) return null;

    out[outIdx++] = (v0 << 2) | (v1 >>> 4);
    if (has2) out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    if (has3) out[outIdx++] = ((v2 & 0x03) << 6) | v3;
  }

  return out;
}

export function deriveEventShortId(eventIdUuid: string): string {
  const fullBytes = uuidToBytes(eventIdUuid);
  return encodeBase64Url(fullBytes.subarray(0, 8));
}

export function generateQrNonce(): Uint8Array {
  const nonce = new Uint8Array(8);
  globalThis.crypto.getRandomValues(nonce);
  return nonce;
}

export interface EventSigningKeyPair {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
  readonly publicKeySpkiB64Url: string;
  readonly privateKeyPkcs8Bytes: Uint8Array;
}

export async function generateEventSigningKeyPair(): Promise<EventSigningKeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));

  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicKeySpkiB64Url: encodeBase64Url(spki),
    privateKeyPkcs8Bytes: pkcs8,
  };
}

export async function importEd25519PublicKey(spkiB64Url: string): Promise<CryptoKey> {
  const spkiBytes = decodeBase64UrlStrict(spkiB64Url);
  if (!spkiBytes) {
    throw new RangeError("Llave pública Ed25519 SPKI Base64URL inválida.");
  }
  const copy = new Uint8Array(spkiBytes);
  return globalThis.crypto.subtle.importKey("spki", copy, { name: "Ed25519" }, false, ["verify"]);
}

export async function importEd25519PrivateKey(pkcs8Bytes: Uint8Array): Promise<CryptoKey> {
  const copy = new Uint8Array(pkcs8Bytes);
  return globalThis.crypto.subtle.importKey("pkcs8", copy, { name: "Ed25519" }, false, ["sign"]);
}

export interface SignTicketQrInput {
  readonly ticketId: string;
  readonly eventId: string;
  readonly keyVersion: number;
  readonly privateKey: CryptoKey;
  readonly nonceBytes?: Uint8Array;
}

export interface SignedTicketQr {
  readonly payload: string;
  readonly eventShortId: string;
  readonly nonceBytes: Uint8Array;
  readonly nonceB64Url: string;
  readonly signatureBytes: Uint8Array;
}

export interface FormatTicketQrPayloadInput {
  readonly ticketId: string;
  readonly eventId: string;
  readonly keyVersion: number;
  readonly nonceBytes: Uint8Array;
  readonly signatureBytes: Uint8Array;
}

export function formatTicketQrPayload(input: FormatTicketQrPayloadInput): string {
  if (!Number.isSafeInteger(input.keyVersion) || input.keyVersion < 1 || input.keyVersion > 32767) {
    throw new RangeError(`keyVersion inválido para QR Ed25519: ${input.keyVersion}`);
  }
  if (input.nonceBytes.length !== 8) {
    throw new RangeError(`nonceBytes debe medir exactamente 8 bytes (recibidos: ${input.nonceBytes.length}).`);
  }
  if (input.signatureBytes.length !== 64) {
    throw new RangeError(
      `signatureBytes debe medir exactamente 64 bytes (recibidos: ${input.signatureBytes.length}).`,
    );
  }
  const ticketIdB64 = encodeBase64Url(uuidToBytes(input.ticketId));
  const eventShortId = deriveEventShortId(input.eventId);
  const nonceB64Url = encodeBase64Url(input.nonceBytes);
  const sigB64Url = encodeBase64Url(input.signatureBytes);
  return `v1.${ticketIdB64}.${eventShortId}.${input.keyVersion}.${nonceB64Url}.${sigB64Url}`;
}

export async function signTicketQr(input: SignTicketQrInput): Promise<SignedTicketQr> {
  if (!Number.isSafeInteger(input.keyVersion) || input.keyVersion < 1 || input.keyVersion > 32767) {
    throw new RangeError(`keyVersion inválido para QR Ed25519: ${input.keyVersion}`);
  }
  const nonceBytes = input.nonceBytes ? new Uint8Array(input.nonceBytes) : generateQrNonce();
  if (nonceBytes.length !== 8) {
    throw new RangeError(`nonceBytes debe medir exactamente 8 bytes (recibidos: ${nonceBytes.length}).`);
  }

  const ticketIdB64 = encodeBase64Url(uuidToBytes(input.ticketId));
  const eventShortId = deriveEventShortId(input.eventId);
  const nonceB64Url = encodeBase64Url(nonceBytes);

  const signingInput = `v1.${ticketIdB64}.${eventShortId}.${input.keyVersion}.${nonceB64Url}`;
  const sigBuf = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" },
    input.privateKey,
    TEXT_ENCODER.encode(signingInput),
  );
  const signatureBytes = new Uint8Array(sigBuf);

  return {
    payload: formatTicketQrPayload({
      ticketId: input.ticketId,
      eventId: input.eventId,
      keyVersion: input.keyVersion,
      nonceBytes,
      signatureBytes,
    }),
    eventShortId,
    nonceBytes,
    nonceB64Url,
    signatureBytes,
  };
}

export interface ParsedTicketQr {
  readonly version: "v1";
  readonly ticketId: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly nonceB64Url: string;
  readonly signatureBytes: Uint8Array;
  readonly signingInput: string;
}

export function parseTicketQrPayload(payload: string): ParsedTicketQr | null {
  // Longitud teórica exacta v1: 2 + 22 + 11 + (1..5) + 11 + 86 + 5 puntos = 138..142
  if (payload.length < 138 || payload.length > 142) return null;
  const parts = payload.split(".");
  if (parts.length !== 6 || parts.some((segment) => segment.length === 0)) return null;

  const version = parts[0]!;
  const ticketB64 = parts[1]!;
  const eventShortId = parts[2]!;
  const keyVerRaw = parts[3]!;
  const nonceB64Url = parts[4]!;
  const sigB64Url = parts[5]!;
  if (version !== "v1") return null;
  if (!/^[1-9]\d{0,4}$/.test(keyVerRaw)) return null;

  const keyVersion = Number.parseInt(keyVerRaw, 10);
  if (keyVersion > 32767) return null;

  const ticketBytes = decodeBase64UrlStrict(ticketB64);
  const eventShortBytes = decodeBase64UrlStrict(eventShortId);
  const nonceBytes = decodeBase64UrlStrict(nonceB64Url);
  const signatureBytes = decodeBase64UrlStrict(sigB64Url);

  if (
    !ticketBytes ||
    ticketBytes.length !== 16 ||
    !eventShortBytes ||
    eventShortBytes.length !== 8 ||
    !nonceBytes ||
    nonceBytes.length !== 8 ||
    !signatureBytes ||
    signatureBytes.length !== 64
  ) {
    return null;
  }

  return {
    version: "v1",
    ticketId: bytesToUuid(ticketBytes),
    eventShortId,
    keyVersion,
    nonceB64Url,
    signatureBytes,
    signingInput: `v1.${ticketB64}.${eventShortId}.${keyVerRaw}.${nonceB64Url}`,
  };
}

export type QrVerifyResult =
  | {
      readonly ok: true;
      readonly ticketId: string;
      readonly eventShortId: string;
      readonly keyVersion: number;
      readonly nonceB64Url: string;
    }
  | {
      readonly ok: false;
      readonly reason: "malformed" | "wrong_event" | "unknown_key_version" | "invalid_signature";
    };

export interface VerifyTicketQrInput {
  readonly payload: string;
  readonly expectedEventId: string;
  readonly publicKeysByVersion: ReadonlyMap<number, CryptoKey>;
}

/**
 * Valida estructural, contextual (mismo evento) y criptográficamente (Ed25519) un QR v1 en <3ms offline.
 */
export async function verifyTicketQr(input: VerifyTicketQrInput): Promise<QrVerifyResult> {
  const parsed = parseTicketQrPayload(input.payload);
  if (!parsed) {
    return { ok: false, reason: "malformed" };
  }

  const expectedShortId = deriveEventShortId(input.expectedEventId);
  if (parsed.eventShortId !== expectedShortId) {
    return { ok: false, reason: "wrong_event" };
  }

  const publicKey = input.publicKeysByVersion.get(parsed.keyVersion);
  if (!publicKey) {
    return { ok: false, reason: "unknown_key_version" };
  }

  const sigCopy = new Uint8Array(parsed.signatureBytes);
  const valid = await globalThis.crypto.subtle.verify(
    { name: "Ed25519" },
    publicKey,
    sigCopy,
    TEXT_ENCODER.encode(parsed.signingInput),
  );

  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }

  return {
    ok: true,
    ticketId: parsed.ticketId,
    eventShortId: parsed.eventShortId,
    keyVersion: parsed.keyVersion,
    nonceB64Url: parsed.nonceB64Url,
  };
}
