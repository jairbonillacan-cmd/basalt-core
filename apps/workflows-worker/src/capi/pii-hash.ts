/**
 * F2-004 (RF-11, ADR-009) — Normalización estricta de PII, hashing SHA-256 hex lowercase
 * (WebCrypto `crypto.subtle.digest`), conversión cent-exacta desde `Cents` BIGINT y
 * guardián `assertNoRawPiiInPayload` para garantizar 0 fugas de PII o tokens en payloads/logs.
 */

import { cents, type Cents } from "@eventos/ticketing-domain";

const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, idx) =>
  idx.toString(16).padStart(2, "0"),
);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const RAW_EMAIL_IN_TEXT_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const RAW_E164_IN_TEXT_RE = /\+[1-9][0-9]{7,14}\b/;
const RAW_SECRET_IN_TEXT_RE =
  /(?:\baccess_token=|\bBearer\s+[A-Za-z0-9._~+/-]{8,}|\bEAA[A-Za-z0-9]{12,})/i;

const HASHED_PII_KEYS = new Set<string>([
  "em",
  "ph",
  "fn",
  "ln",
  "ct",
  "st",
  "country",
  "external_id",
  "email",
  "phone",
]);

const SENSITIVE_QUERY_PARAM_RE = /(?:^|_)(?:email|mail|phone|tel|token|secret|password|client_secret)(?:$|_)|^(?:e|ph|fn|ln)$/i;

const DEFAULT_COUNTRY_CODE = "mx";
const MAX_SAFE_DECIMAL_CENTS = 9_007_199_254_740_991n;

export interface RawUserPiiInput {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly city?: string | undefined;
  readonly state?: string | undefined;
  readonly country?: string | undefined;
  readonly externalId?: string | undefined;
}

export interface HashedUserPii {
  readonly emailHash?: string | undefined;
  readonly phoneHash?: string | undefined;
  readonly firstNameHash?: string | undefined;
  readonly lastNameHash?: string | undefined;
  readonly cityHash?: string | undefined;
  readonly stateHash?: string | undefined;
  readonly countryHash: string;
  readonly externalIdHash?: string | undefined;
}

export interface SensitivePiiSignals {
  readonly emails?: readonly string[] | undefined;
  readonly phones?: readonly string[] | undefined;
  readonly names?: readonly string[] | undefined;
  readonly secrets?: readonly string[] | undefined;
}

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value);
}

/**
 * Normaliza email según especificaciones Meta CAPI & TikTok Events API (`trim().toLowerCase()`).
 */
export function normalizeEmail(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 254) return null;
  if (!STRICT_EMAIL_RE.test(normalized)) return null;
  return normalized;
}

/**
 * Normaliza teléfono a dígitos E.164 sin `+`, espacios, guiones ni ceros a la izquierda.
 * Ejemplo: `+52 (55) 1234-5678` -> `525512345678`.
 */
export function normalizePhone(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const digits = raw.replace(/\D+/g, "").replace(/^0+/, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}

/**
 * Normaliza nombre, apellido, ciudad o estado (`trim().toLowerCase()` sin puntuación).
 */
export function normalizePiiText(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0 || cleaned.length > 120) return null;
  return cleaned;
}

/**
 * Normaliza país a código ISO-3166-1 alpha-2 lowercase; por defecto `"mx"`.
 */
export function normalizeCountry(raw?: string): string {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return DEFAULT_COUNTRY_CODE;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "mexico" || trimmed === "méxico") return DEFAULT_COUNTRY_CODE;
  const letters = trimmed.replace(/[^a-z]/g, "");
  if (letters.length === 2) return letters;
  return DEFAULT_COUNTRY_CODE;
}

/**
 * Normaliza `external_id` (UUID/ID de cuenta o comprador) antes de SHA-256.
 */
export function normalizeExternalId(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 128) return null;
  return normalized;
}

/**
 * Calcula SHA-256 hex lowercase usando WebCrypto (`crypto.subtle.digest`).
 */
export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += HEX_BYTE[view[i]!]!;
  }
  return hex;
}

/**
 * Normaliza y hashea en paralelo todos los atributos PII permitidos para CAPI.
 */
export async function hashUserPii(input: RawUserPiiInput): Promise<HashedUserPii> {
  const normEmail = input.email !== undefined ? normalizeEmail(input.email) : null;
  const normPhone = input.phone !== undefined ? normalizePhone(input.phone) : null;
  const normFirst = input.firstName !== undefined ? normalizePiiText(input.firstName) : null;
  const normLast = input.lastName !== undefined ? normalizePiiText(input.lastName) : null;
  const normCity = input.city !== undefined ? normalizePiiText(input.city) : null;
  const normState = input.state !== undefined ? normalizePiiText(input.state) : null;
  const normCountry = normalizeCountry(input.country);
  const normExtId = input.externalId !== undefined ? normalizeExternalId(input.externalId) : null;

  const [
    emailHash,
    phoneHash,
    firstNameHash,
    lastNameHash,
    cityHash,
    stateHash,
    countryHash,
    externalIdHash,
  ] = await Promise.all([
    normEmail ? sha256Hex(normEmail) : Promise.resolve(undefined),
    normPhone ? sha256Hex(normPhone) : Promise.resolve(undefined),
    normFirst ? sha256Hex(normFirst) : Promise.resolve(undefined),
    normLast ? sha256Hex(normLast) : Promise.resolve(undefined),
    normCity ? sha256Hex(normCity) : Promise.resolve(undefined),
    normState ? sha256Hex(normState) : Promise.resolve(undefined),
    sha256Hex(normCountry),
    normExtId ? sha256Hex(normExtId) : Promise.resolve(undefined),
  ]);

  return {
    ...(emailHash !== undefined ? { emailHash } : {}),
    ...(phoneHash !== undefined ? { phoneHash } : {}),
    ...(firstNameHash !== undefined ? { firstNameHash } : {}),
    ...(lastNameHash !== undefined ? { lastNameHash } : {}),
    ...(cityHash !== undefined ? { cityHash } : {}),
    ...(stateHash !== undefined ? { stateHash } : {}),
    countryHash,
    ...(externalIdHash !== undefined ? { externalIdHash } : {}),
  };
}

/**
 * Convierte centavos `Cents` BIGINT a número decimal JSON cent-exacto sin acumulación flotante.
 * Ejemplo: `110904n` -> `1109.04`, `1999n` -> `19.99`, `100000n` -> `1000`.
 */
export function centsToDecimalNumber(amount: Cents | number): number {
  const safeCents = cents(amount);
  if (safeCents > MAX_SAFE_DECIMAL_CENTS) {
    throw new RangeError("CENTS_DECIMAL_OVERFLOW: Monto en centavos excede entero seguro.");
  }
  const whole = safeCents / 100n;
  const frac = safeCents % 100n;
  const decimalText = `${whole.toString()}.${frac.toString().padStart(2, "0")}`;
  return Number(decimalText);
}

/**
 * Limpia query params potencialmente sensibles (email/phone/tokens) de `event_source_url`
 * preservando parámetros de atribución seguros (`utm_*`, `fbclid`, `ttclid`, `rp`).
 */
export function sanitizeEventSourceUrl(rawUrl?: string): string | undefined {
  if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) return undefined;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2_048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    parsed.username = "";
    parsed.password = "";
    const keysToDelete: string[] = [];
    for (const [key, val] of parsed.searchParams.entries()) {
      if (
        SENSITIVE_QUERY_PARAM_RE.test(key) ||
        RAW_EMAIL_IN_TEXT_RE.test(val) ||
        RAW_E164_IN_TEXT_RE.test(val)
      ) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function inspectNodeForRawPii(
  node: unknown,
  path: string,
  insideUserObject: boolean,
  seen: WeakSet<object>,
): void {
  if (typeof node === "string") {
    if (RAW_EMAIL_IN_TEXT_RE.test(node)) {
      throw new Error(`RAW_PII_LEAK_DETECTED: correo en texto plano detectado en "${path}".`);
    }
    if (RAW_E164_IN_TEXT_RE.test(node)) {
      throw new Error(`RAW_PII_LEAK_DETECTED: teléfono E.164 en texto plano detectado en "${path}".`);
    }
    if (RAW_SECRET_IN_TEXT_RE.test(node)) {
      throw new Error(`RAW_SECRET_LEAK_DETECTED: token/secreto detectado en "${path}".`);
    }
    return;
  }

  if (typeof node === "object" && node !== null) {
    if (seen.has(node)) return;
    seen.add(node);
  }

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      inspectNodeForRawPii(node[i], `${path}[${i}]`, insideUserObject, seen);
    }
    return;
  }

  if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      const nextPath = path ? `${path}.${key}` : key;
      const isUserBranch = insideUserObject || key === "user_data" || key === "user";

      if (isUserBranch && HASHED_PII_KEYS.has(key) && value !== undefined && value !== null) {
        if (typeof value === "string") {
          if (!isSha256Hex(value)) {
            throw new Error(
              `RAW_PII_LEAK_DETECTED: campo "${nextPath}" debe contener exclusivamente hash SHA-256 hex lowercase.`,
            );
          }
        } else if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i += 1) {
            const entry: unknown = value[i];
            if (typeof entry !== "string" || !isSha256Hex(entry)) {
              throw new Error(
                `RAW_PII_LEAK_DETECTED: elemento "${nextPath}[${i}]" debe contener exclusivamente hash SHA-256 hex lowercase.`,
              );
            }
          }
        } else {
          throw new Error(`RAW_PII_LEAK_DETECTED: tipo inválido en campo PII "${nextPath}".`);
        }
      }

      inspectNodeForRawPii(value, nextPath, isUserBranch, seen);
    }
  }
}

/**
 * Guardián determinista para contratos y tests: garantiza que ningún payload HTTP ni log JSON
 * contenga correo, teléfono, nombre sin hashear ni tokens/secretos en texto plano.
 */
export function assertNoRawPiiInPayload(
  payload: unknown,
  sensitive?: SensitivePiiSignals,
): void {
  inspectNodeForRawPii(payload, "root", false, new WeakSet<object>());

  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (!serialized) return;
  const serializedLower = serialized.toLowerCase();

  if (sensitive?.emails) {
    for (const rawEmail of sensitive.emails) {
      const trimmedLower = rawEmail.trim().toLowerCase();
      if (trimmedLower.length >= 3 && serializedLower.includes(trimmedLower)) {
        throw new Error("RAW_PII_LEAK_DETECTED: correo sensible presente en payload o log.");
      }
    }
  }

  if (sensitive?.phones) {
    for (const rawPhone of sensitive.phones) {
      const trimmed = rawPhone.trim();
      const normalizedDigits = normalizePhone(rawPhone);
      if (trimmed.length >= 7 && serialized.includes(trimmed)) {
        throw new Error("RAW_PII_LEAK_DETECTED: teléfono original presente en payload o log.");
      }
      if (normalizedDigits && serialized.includes(normalizedDigits)) {
        throw new Error("RAW_PII_LEAK_DETECTED: teléfono normalizado presente en payload o log.");
      }
    }
  }

  if (sensitive?.names) {
    for (const rawName of sensitive.names) {
      const normName = normalizePiiText(rawName);
      if (normName && normName.length >= 3 && serializedLower.includes(normName)) {
        throw new Error("RAW_PII_LEAK_DETECTED: nombre sensible presente en payload o log.");
      }
    }
  }

  if (sensitive?.secrets) {
    for (const secret of sensitive.secrets) {
      const trimmed = secret.trim();
      if (trimmed.length >= 6 && serialized.includes(trimmed)) {
        throw new Error("RAW_SECRET_LEAK_DETECTED: secreto o access token expuesto en payload o log.");
      }
    }
  }
}
