/**
 * F1-003 (🔴 Tier Rojo) — Primitivas criptográficas 100% WebCrypto para autenticación y RBAC.
 * - Cero `Math.random()` (ADR-010).
 * - Comparación en tiempo constante sobre digests SHA-256 / bytes de longitud fija.
 * - Verificación real WebCrypto para HMAC-SHA256, ECDSA P-256 (WebAuthn ES256 DER->P1363) y Ed25519 (EdDSA).
 * - Redacción estructural anti-PII en telemetría JSON.
 */

import { decodeBase64UrlStrict, encodeBase64Url } from "@eventos/ticketing-domain";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export function utf8Encode(value: string): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(value);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

export function utf8DecodeStrict(bytes: Uint8Array): string | null {
  try {
    return TEXT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

export function toArrayBufferCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(length) || length < 1 || length > 4096) {
    throw new RangeError(`Longitud aleatoria inválida: ${length}`);
  }
  const out = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function randomBase64Url(byteLength: number): string {
  return encodeBase64Url(randomBytes(byteLength));
}

/**
 * Genera un código OTP numérico uniforme de N dígitos mediante rejection sampling
 * sobre `crypto.getRandomValues` (cero sesgo de módulo, cero Math.random()).
 */
export function generateNumericOtp(digits = 6): string {
  if (!Number.isSafeInteger(digits) || digits < 4 || digits > 8) {
    throw new RangeError(`Cantidad de dígitos OTP inválida: ${digits}`);
  }
  const modulus = 10 ** digits;
  const maxUnbiased = Math.floor(0x1_0000_0000 / modulus) * modulus;
  const buf = new Uint32Array(1);

  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    const candidate = buf[0] ?? 0;
    if (candidate < maxUnbiased) {
      return (candidate % modulus).toString().padStart(digits, "0");
    }
  }
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const data = typeof input === "string" ? utf8Encode(input) : toArrayBufferCopy(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return encodeBase64Url(await sha256Bytes(input));
}

async function hmacSha256Bytes(
  secret: string,
  message: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (secret.length === 0) {
    throw new RangeError("El secreto HMAC no puede estar vacío.");
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    utf8Encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, utf8Encode(message));
  return new Uint8Array(sig);
}

export async function hmacSha256Base64Url(secret: string, message: string): Promise<string> {
  return encodeBase64Url(await hmacSha256Bytes(secret, message));
}

/**
 * Comparación en tiempo constante para buffers de igual longitud.
 * No retorna temprano al encontrar el primer byte distinto.
 */
export function timingSafeEqualFixedBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Comparación en tiempo constante para cadenas de longitud arbitraria:
 * compara sus digests SHA-256 de 32 bytes y la igualdad exacta de longitud en un único acumulador XOR.
 */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < digestA.byteLength; i += 1) {
    diff |= (digestA[i] ?? 0) ^ (digestB[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Decodifica Base64URL permitiendo opcionalmente padding `=` al final (algunos navegadores
 * o clientes WebAuthn heredados envían padding), validando estrictamente alfabeto canónico.
 */
export function decodeBase64UrlFlexible(input: string): Uint8Array | null {
  const trimmed = input.replace(/=+$/, "");
  if (trimmed.length === 0) return null;
  return decodeBase64UrlStrict(trimmed);
}

/**
 * Convierte una firma ECDSA P-256 ASN.1 DER (emitida por autenticadores WebAuthn ES256)
 * al formato raw IEEE P1363 (r || s, 64 bytes) requerido por `crypto.subtle.verify`.
 * Si la firma ya mide 64 bytes raw, la acepta directamente.
 */
function ecdsaDerToRawP256(signature: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (signature.byteLength === 64) {
    return toArrayBufferCopy(signature);
  }
  // Mínimo DER válido: 0x30 len 0x02 rLen r... 0x02 sLen s...
  if (signature.byteLength < 8 || signature[0] !== 0x30) {
    return null;
  }

  let offset = 1;
  const seqLen = signature[offset] ?? 0;
  offset += 1;
  if (seqLen & 0x80) {
    // Longitud extendida no esperada para firmas P-256 (~70-72 bytes)
    return null;
  }
  if (offset + seqLen !== signature.byteLength) {
    return null;
  }

  const readDerInt32 = (): Uint8Array | null => {
    if (offset + 2 > signature.byteLength || signature[offset] !== 0x02) return null;
    offset += 1;
    const len = signature[offset] ?? 0;
    offset += 1;
    if (len === 0 || offset + len > signature.byteLength) return null;

    let slice = signature.subarray(offset, offset + len);
    offset += len;

    // Retirar un único byte 0x00 de signo positivo cuando r/s tiene MSB=1
    if (slice.byteLength === 33 && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.byteLength > 32) return null;

    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.byteLength);
    return padded;
  };

  const r = readDerInt32();
  const s = readDerInt32();
  if (!r || !s || offset !== signature.byteLength) {
    return null;
  }

  const raw = new Uint8Array(new ArrayBuffer(64));
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

/**
 * Valida criptográficamente una llave pública SPKI (ECDSA P-256 o Ed25519) vía WebCrypto
 * antes de persistir una Passkey recién registrada.
 */
export async function validateWebAuthnPublicKeySpki(
  algorithm: "ES256" | "EdDSA",
  publicKeySpkiB64Url: string,
): Promise<boolean> {
  const spkiBytes = decodeBase64UrlFlexible(publicKeySpkiB64Url);
  if (!spkiBytes || spkiBytes.byteLength < 32) return false;
  try {
    if (algorithm === "EdDSA") {
      await globalThis.crypto.subtle.importKey(
        "spki",
        toArrayBufferCopy(spkiBytes),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return true;
    }
    await globalThis.crypto.subtle.importKey(
      "spki",
      toArrayBufferCopy(spkiBytes),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifica una firma WebAuthn real sobre `signedData = authenticatorData || SHA-256(clientDataJSON)`
 * utilizando exclusivamente WebCrypto (`ES256` ECDSA P-256 o `EdDSA` Ed25519).
 */
export async function verifyWebAuthnSignature(input: {
  readonly algorithm: "ES256" | "EdDSA";
  readonly publicKeySpkiB64Url: string;
  readonly signedData: Uint8Array;
  readonly signatureBytes: Uint8Array;
}): Promise<boolean> {
  const spkiBytes = decodeBase64UrlFlexible(input.publicKeySpkiB64Url);
  if (!spkiBytes) return false;

  try {
    if (input.algorithm === "EdDSA") {
      const publicKey = await globalThis.crypto.subtle.importKey(
        "spki",
        toArrayBufferCopy(spkiBytes),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return await globalThis.crypto.subtle.verify(
        { name: "Ed25519" },
        publicKey,
        toArrayBufferCopy(input.signatureBytes),
        toArrayBufferCopy(input.signedData),
      );
    }

    const rawSig = ecdsaDerToRawP256(input.signatureBytes);
    if (!rawSig) return false;

    const publicKey = await globalThis.crypto.subtle.importKey(
      "spki",
      toArrayBufferCopy(spkiBytes),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      rawSig,
      toArrayBufferCopy(input.signedData),
    );
  } catch {
    return false;
  }
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(a.byteLength + b.byteLength));
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Evento de auditoría estructurado con prohibición estructural de PII/secretos.
 */
export interface SafeAuthAuditEvent {
  readonly event: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly code?: string | undefined;
  readonly requestId?: string | undefined;
  readonly userId?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly provider?: string | undefined;
  readonly timestamp: string;
}

export function emitSafeAuditLog(event: SafeAuthAuditEvent): void {
  // Emite JSON estructurado sin PII (jamás email, teléfono, OTP, token ni cookie)
  console.info(JSON.stringify({ service: "eventos-api-core", domain: "auth", ...event }));
}
