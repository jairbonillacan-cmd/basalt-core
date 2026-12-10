/**
 * F1-003 (🔴 Tier Rojo) — Passkeys WebAuthn (Conditional UI, Modal, Immediate UI y Step-Up Reauthentication).
 * Cumple ADR-006 y modern-web-guidance (`passkey-authentication`, `quick-sign-ins`, `passkey-reauthentication`):
 * - `rpId` explícito definido en servidor (devuelto al cliente para Signal API; jamás `window.location.hostname`).
 * - `expectedUserVerification` persistido en el reto server-side (nunca confiado al cliente).
 * - `allowCredentials: []` para discoverable/conditional/immediate; restringido a credenciales del usuario activo en `reauth`.
 * - Verificación criptográfica real WebCrypto (`ES256` ECDSA P-256 / `EdDSA` Ed25519) sobre `authenticatorData || SHA-256(clientDataJSON)`.
 * - HTTP `404` (`PASSKEY_CREDENTIAL_NOT_FOUND`) cuando la credencial no existe en BD -> dispara `PublicKeyCredential.signalUnknownCredential()`.
 * - Verificación de `rpIdHash`, flags `UP`/`UV`, `origin` allowlist y `signCount` anti-clonación.
 */

import { encodeBase64Url, generateUuidV7 } from "@eventos/ticketing-domain";
import {
  concatBytes,
  decodeBase64UrlFlexible,
  emitSafeAuditLog,
  randomBase64Url,
  sha256Bytes,
  timingSafeEqualFixedBytes,
  toArrayBufferCopy,
  utf8DecodeStrict,
  validateWebAuthnPublicKeySpki,
  verifyWebAuthnSignature,
} from "./crypto";
import { isAllowedOrigin } from "./session";
import type { AuthStore } from "./store";
import type { AuthUser, PasskeyChallengeMode, PasskeyRecord } from "./types";

const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const BASE64URL_CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{16,512}$/;

const FLAG_UP = 0x01; // User Present
const FLAG_UV = 0x04; // User Verified
const FLAG_AT = 0x40; // Attested Credential Data included
const FLAG_ED = 0x80; // Extension Data included

// RFC 8410 DER SubjectPublicKeyInfo prefix for raw 32-byte Ed25519 public key
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

type CborValue =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | readonly CborValue[]
  | ReadonlyMap<number | string, CborValue>;

function readCborUintArg(
  bytes: Uint8Array,
  offset: number,
  addl: number,
): { readonly value: number; readonly nextOffset: number } | null {
  if (addl < 24) {
    return { value: addl, nextOffset: offset };
  }
  if (addl === 24) {
    if (offset + 1 > bytes.byteLength) return null;
    return { value: bytes[offset]!, nextOffset: offset + 1 };
  }
  if (addl === 25) {
    if (offset + 2 > bytes.byteLength) return null;
    const value = (bytes[offset]! << 8) | bytes[offset + 1]!;
    return { value, nextOffset: offset + 2 };
  }
  if (addl === 26) {
    if (offset + 4 > bytes.byteLength) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
    return { value: view.getUint32(0, false), nextOffset: offset + 4 };
  }
  return null;
}

function decodeCborItem(
  bytes: Uint8Array,
  offset: number,
  depth = 0,
): { readonly value: CborValue; readonly nextOffset: number } | null {
  if (depth > 8 || offset >= bytes.byteLength) return null;
  const initial = bytes[offset]!;
  const majorType = initial >> 5;
  const addl = initial & 0x1f;
  const afterHeader = offset + 1;

  if (majorType === 0) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg) return null;
    return { value: arg.value, nextOffset: arg.nextOffset };
  }
  if (majorType === 1) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg) return null;
    return { value: -1 - arg.value, nextOffset: arg.nextOffset };
  }
  if (majorType === 2) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg || arg.nextOffset + arg.value > bytes.byteLength) return null;
    const slice = bytes.subarray(arg.nextOffset, arg.nextOffset + arg.value);
    return { value: slice, nextOffset: arg.nextOffset + arg.value };
  }
  if (majorType === 3) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg || arg.nextOffset + arg.value > bytes.byteLength) return null;
    const text = utf8DecodeStrict(bytes.subarray(arg.nextOffset, arg.nextOffset + arg.value));
    if (text === null) return null;
    return { value: text, nextOffset: arg.nextOffset + arg.value };
  }
  if (majorType === 4) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg || arg.value > 64) return null;
    const arr: CborValue[] = [];
    let cursor = arg.nextOffset;
    for (let i = 0; i < arg.value; i += 1) {
      const item = decodeCborItem(bytes, cursor, depth + 1);
      if (!item) return null;
      arr.push(item.value);
      cursor = item.nextOffset;
    }
    return { value: arr, nextOffset: cursor };
  }
  if (majorType === 5) {
    const arg = readCborUintArg(bytes, afterHeader, addl);
    if (!arg || arg.value > 64) return null;
    const map = new Map<number | string, CborValue>();
    let cursor = arg.nextOffset;
    for (let i = 0; i < arg.value; i += 1) {
      const key = decodeCborItem(bytes, cursor, depth + 1);
      if (!key || (typeof key.value !== "number" && typeof key.value !== "string")) {
        return null;
      }
      const val = decodeCborItem(bytes, key.nextOffset, depth + 1);
      if (!val) return null;
      map.set(key.value, val.value);
      cursor = val.nextOffset;
    }
    return { value: map, nextOffset: cursor };
  }
  if (majorType === 7) {
    if (addl === 20) return { value: false, nextOffset: afterHeader };
    if (addl === 21) return { value: true, nextOffset: afterHeader };
    if (addl === 22) return { value: null, nextOffset: afterHeader };
    return null;
  }
  return null;
}

function extractAuthDataFromAttestationObject(attestationB64Url: string): Uint8Array | null {
  const bytes = decodeBase64UrlFlexible(attestationB64Url);
  if (!bytes || bytes.byteLength < 10 || bytes.byteLength > 16_384) return null;
  const decoded = decodeCborItem(bytes, 0);
  if (!decoded || decoded.nextOffset !== bytes.byteLength || !(decoded.value instanceof Map)) {
    return null;
  }
  const authData = decoded.value.get("authData");
  if (!(authData instanceof Uint8Array) || authData.byteLength < 55) return null;
  return authData;
}

async function deriveSpkiFromCosePublicKey(
  coseMap: ReadonlyMap<number | string, CborValue>,
): Promise<{ readonly algorithm: "ES256" | "EdDSA"; readonly spkiBytes: Uint8Array } | null> {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  const crv = coseMap.get(-1);

  // ES256: EC2 (kty=2), alg=-7, crv=P-256 (1), x (32B), y (32B)
  if (kty === 2 && alg === -7 && crv === 1) {
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (!(x instanceof Uint8Array) || x.byteLength !== 32) return null;
    if (!(y instanceof Uint8Array) || y.byteLength !== 32) return null;
    try {
      const cryptoKey = await globalThis.crypto.subtle.importKey(
        "jwk",
        {
          kty: "EC",
          crv: "P-256",
          x: encodeBase64Url(x),
          y: encodeBase64Url(y),
          ext: true,
        },
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["verify"],
      );
      const spkiBuf = await globalThis.crypto.subtle.exportKey("spki", cryptoKey);
      return { algorithm: "ES256", spkiBytes: new Uint8Array(spkiBuf) };
    } catch {
      return null;
    }
  }

  // EdDSA: OKP (kty=1), alg=-8, crv=Ed25519 (6), x (32B)
  if (kty === 1 && alg === -8 && crv === 6) {
    const x = coseMap.get(-2);
    if (!(x instanceof Uint8Array) || x.byteLength !== 32) return null;
    const spkiBytes = concatBytes(ED25519_SPKI_PREFIX, x);
    try {
      await globalThis.crypto.subtle.importKey(
        "spki",
        toArrayBufferCopy(spkiBytes),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return { algorithm: "EdDSA", spkiBytes };
    } catch {
      return null;
    }
  }

  return null;
}

export interface WebAuthnAllowCredentialDto {
  readonly id: string;
  readonly type: "public-key";
  readonly transports?: readonly string[] | undefined;
}

export interface PasskeyLoginOptionsDto {
  readonly challenge: string;
  readonly rpId: string;
  readonly timeout: number;
  readonly userVerification: "preferred" | "required";
  readonly allowCredentials?: readonly WebAuthnAllowCredentialDto[] | undefined;
}

export interface PasskeyAssertionInput {
  readonly id: string;
  readonly rawId?: string | undefined;
  readonly type: "public-key";
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle?: string | null | undefined;
  };
}

export interface PasskeyRegistrationVerifyInput {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData?: string | undefined;
  readonly attestationObject?: string | undefined;
  readonly publicKeySpkiB64Url?: string | undefined;
  readonly algorithm: "ES256" | "EdDSA";
  readonly deviceType?: "singleDevice" | "multiDevice" | undefined;
  readonly backedUp?: boolean | undefined;
  readonly transports?: readonly string[] | undefined;
  readonly name?: string | undefined;
}

export function buildWellKnownWebAuthnOrigins(
  environment: string,
  extraOrigins?: readonly string[],
): readonly string[] {
  const origins = new Set<string>(["https://eventos.now", "https://studio.eventos.now"]);
  if (environment === "development" || environment === "test") {
    origins.add("http://localhost:3000");
    origins.add("http://127.0.0.1:3000");
  }
  if (extraOrigins) {
    for (const origin of extraOrigins) {
      if (isAllowedOrigin(origin, environment, extraOrigins)) {
        origins.add(origin);
      }
    }
  }
  return [...origins];
}

export function createPasskeyLoginOptions(input: {
  readonly store: AuthStore;
  readonly rpId: string;
  readonly mode: Exclude<PasskeyChallengeMode, "register">;
  readonly activeUser?: AuthUser | null | undefined;
  readonly nowMs?: number | undefined;
}):
  | { readonly ok: true; readonly options: PasskeyLoginOptionsDto }
  | { readonly ok: false; readonly status: 401 | 400; readonly code: string; readonly message: string } {
  const nowMs = input.nowMs ?? Date.now();

  if (input.mode === "reauth" && !input.activeUser) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      message: "Se requiere una sesión activa para reautenticación con Passkey.",
    };
  }

  const challenge = randomBase64Url(32);
  const expectedUserVerification: "preferred" | "required" =
    input.mode === "reauth" ? "required" : "preferred";

  let allowCredentials: readonly WebAuthnAllowCredentialDto[] | undefined;
  if (input.mode === "reauth" && input.activeUser) {
    const userPasskeys = input.store.listPasskeysByUser(input.activeUser.id);
    if (userPasskeys.length === 0) {
      return {
        ok: false,
        status: 400,
        code: "NO_REGISTERED_PASSKEYS",
        message: "Tu cuenta no tiene Passkeys registradas para reautenticación.",
      };
    }
    allowCredentials = userPasskeys.map((pk) => ({
      id: pk.credentialId,
      type: "public-key",
      ...(pk.transports.length > 0 ? { transports: pk.transports } : {}),
    }));
  } else if (input.mode !== "immediate") {
    // Conditional UI y Modal usan lista vacía `[]` para credenciales descubribles;
    // Immediate UI omite `allowCredentials` por guía `quick-sign-ins`.
    allowCredentials = [];
  }

  input.store.savePasskeyChallenge({
    challenge,
    rpId: input.rpId,
    mode: input.mode,
    expectedUserVerification,
    expectedUserId: input.mode === "reauth" ? (input.activeUser?.id ?? null) : null,
    expiresAtMs: nowMs + PASSKEY_CHALLENGE_TTL_MS,
    consumedAtMs: null,
  });

  return {
    ok: true,
    options: {
      challenge,
      rpId: input.rpId,
      timeout: 60_000,
      userVerification: expectedUserVerification,
      ...(allowCredentials !== undefined ? { allowCredentials } : {}),
    },
  };
}

function parseClientDataJson(rawB64Url: string): {
  readonly rawBytes: Uint8Array;
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
  readonly crossOrigin: boolean;
} | null {
  const rawBytes = decodeBase64UrlFlexible(rawB64Url);
  if (!rawBytes || rawBytes.byteLength === 0 || rawBytes.byteLength > 4096) return null;
  const text = utf8DecodeStrict(rawBytes);
  if (!text) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const typeVal: unknown = Reflect.get(parsed, "type");
  const challengeVal: unknown = Reflect.get(parsed, "challenge");
  const originVal: unknown = Reflect.get(parsed, "origin");
  const crossOriginVal: unknown = Reflect.get(parsed, "crossOrigin");

  if (
    typeof typeVal !== "string" ||
    typeof challengeVal !== "string" ||
    typeof originVal !== "string"
  ) {
    return null;
  }

  return {
    rawBytes,
    type: typeVal,
    challenge: challengeVal,
    origin: originVal,
    crossOrigin: crossOriginVal === true,
  };
}

export type VerifyPasskeyAssertionResult =
  | {
      readonly ok: true;
      readonly user: AuthUser;
      readonly passkey: PasskeyRecord;
      readonly mode: Exclude<PasskeyChallengeMode, "register">;
      readonly userVerified: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404;
      readonly code: string;
      readonly message: string;
    };

export async function verifyPasskeyLoginAssertion(input: {
  readonly store: AuthStore;
  readonly assertion: PasskeyAssertionInput;
  readonly environment: string;
  readonly extraAllowedOrigins?: readonly string[] | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}): Promise<VerifyPasskeyAssertionResult> {
  const nowMs = input.nowMs ?? Date.now();
  const clientData = parseClientDataJson(input.assertion.response.clientDataJSON);
  if (!clientData || clientData.type !== "webauthn.get" || clientData.crossOrigin) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_CLIENT_DATA",
      message: "Los datos del autenticador WebAuthn son inválidos.",
    };
  }

  if (!isAllowedOrigin(clientData.origin, input.environment, input.extraAllowedOrigins)) {
    return {
      ok: false,
      status: 403,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "El origen de la credencial WebAuthn no está autorizado.",
    };
  }

  // Consumo atómico single-use del reto efímero
  const challengeRecord = input.store.consumePasskeyChallengeAtomically(clientData.challenge, nowMs);
  if (!challengeRecord || challengeRecord.mode === "register") {
    return {
      ok: false,
      status: 401,
      code: "WEBAUTHN_CHALLENGE_INVALID",
      message: "El reto de autenticación expiró o ya fue utilizado.",
    };
  }

  const credentialId = input.assertion.id.trim();
  const storedPasskey = input.store.getPasskeyByCredentialId(credentialId);
  if (!storedPasskey) {
    // HTTP 404 explícito para que el cliente ejecute WebAuthn Signal API (`signalUnknownCredential`)
    emitSafeAuditLog({
      event: "passkey.verify.unknown_credential",
      outcome: "deny",
      code: "PASSKEY_CREDENTIAL_NOT_FOUND",
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 404,
      code: "PASSKEY_CREDENTIAL_NOT_FOUND",
      message: "La Passkey presentada ya no está registrada en eventos.now.",
    };
  }

  // Step-Up Reauthentication: garantizar que la credencial pertenece al usuario autenticado
  if (
    challengeRecord.mode === "reauth" &&
    (!challengeRecord.expectedUserId || storedPasskey.userId !== challengeRecord.expectedUserId)
  ) {
    return {
      ok: false,
      status: 403,
      code: "PASSKEY_OWNER_MISMATCH",
      message: "La Passkey no corresponde a la cuenta autenticada.",
    };
  }

  // Validar estructura binaria de authenticatorData (mínimo 37 bytes: 32 rpIdHash + 1 flags + 4 signCount)
  const authDataBytes = decodeBase64UrlFlexible(input.assertion.response.authenticatorData);
  const sigBytes = decodeBase64UrlFlexible(input.assertion.response.signature);
  if (!authDataBytes || authDataBytes.byteLength < 37 || !sigBytes || sigBytes.byteLength === 0) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "Estructura de authenticatorData o firma WebAuthn inválida.",
    };
  }

  // 1. Verificar rpIdHash en tiempo constante
  const expectedRpIdHash = await sha256Bytes(challengeRecord.rpId);
  const actualRpIdHash = authDataBytes.subarray(0, 32);
  if (!timingSafeEqualFixedBytes(actualRpIdHash, expectedRpIdHash)) {
    return {
      ok: false,
      status: 403,
      code: "WEBAUTHN_RP_ID_MISMATCH",
      message: "El RP ID de la Passkey no coincide con eventos.now.",
    };
  }

  // 2. Verificar flags UP (obligatorio) y UV (obligatorio cuando expectedUserVerification === "required")
  const flags = authDataBytes[32] ?? 0;
  const userPresent = (flags & FLAG_UP) !== 0;
  const userVerified = (flags & FLAG_UV) !== 0;

  if (!userPresent) {
    return {
      ok: false,
      status: 401,
      code: "WEBAUTHN_USER_PRESENCE_REQUIRED",
      message: "Se requiere confirmación física del usuario en el autenticador.",
    };
  }
  if (challengeRecord.expectedUserVerification === "required" && !userVerified) {
    return {
      ok: false,
      status: 403,
      code: "USER_VERIFICATION_REQUIRED",
      message: "Esta operación sensible exige verificación biométrica o PIN del dispositivo.",
    };
  }

  // 3. Verificación criptográfica real WebCrypto sobre authenticatorData || SHA-256(clientDataJSON)
  const clientDataHash = await sha256Bytes(clientData.rawBytes);
  const signedData = concatBytes(authDataBytes, clientDataHash);
  const signatureValid = await verifyWebAuthnSignature({
    algorithm: storedPasskey.algorithm,
    publicKeySpkiB64Url: storedPasskey.publicKeySpkiB64Url,
    signedData,
    signatureBytes: sigBytes,
  });
  if (!signatureValid) {
    emitSafeAuditLog({
      event: "passkey.verify.bad_signature",
      outcome: "deny",
      code: "WEBAUTHN_SIGNATURE_INVALID",
      userId: storedPasskey.userId,
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 401,
      code: "WEBAUTHN_SIGNATURE_INVALID",
      message: "No fue posible verificar criptográficamente la Passkey.",
    };
  }

  // 4. Verificación monotónica de signCount anti-clonación (WebAuthn L2/L3 §7.2)
  const view = new DataView(
    authDataBytes.buffer,
    authDataBytes.byteOffset + 33,
    4,
  );
  const nextCounter = view.getUint32(0, false);
  if ((storedPasskey.counter > 0 || nextCounter > 0) && nextCounter <= storedPasskey.counter) {
    emitSafeAuditLog({
      event: "passkey.verify.clone_detected",
      outcome: "deny",
      code: "PASSKEY_CLONE_DETECTED",
      userId: storedPasskey.userId,
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 403,
      code: "PASSKEY_CLONE_DETECTED",
      message: "Se detectó una anomalía en el contador de la Passkey. Inicia sesión con otro método.",
    };
  }
  input.store.updatePasskeyCounter(storedPasskey.credentialId, nextCounter);

  const user = input.store.getUserById(storedPasskey.userId);
  if (!user) {
    return {
      ok: false,
      status: 404,
      code: "PASSKEY_CREDENTIAL_NOT_FOUND",
      message: "No existe una cuenta asociada a esta Passkey.",
    };
  }

  emitSafeAuditLog({
    event: "passkey.verify.success",
    outcome: "allow",
    userId: user.id,
    provider: "passkey",
    requestId: input.requestId,
    timestamp: new Date(nowMs).toISOString(),
  });

  return {
    ok: true,
    user,
    passkey: { ...storedPasskey, counter: nextCounter },
    mode: challengeRecord.mode,
    userVerified,
  };
}

export function createPasskeyRegistrationOptions(input: {
  readonly store: AuthStore;
  readonly rpId: string;
  readonly user: AuthUser;
  readonly nowMs?: number | undefined;
}): {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: "public-key"; readonly alg: -7 | -8 }>;
  readonly excludeCredentials: readonly WebAuthnAllowCredentialDto[];
  readonly authenticatorSelection: {
    readonly residentKey: "required";
    readonly userVerification: "preferred";
  };
  readonly timeout: number;
} {
  const nowMs = input.nowMs ?? Date.now();
  const challenge = randomBase64Url(32);

  input.store.savePasskeyChallenge({
    challenge,
    rpId: input.rpId,
    mode: "register",
    expectedUserVerification: "preferred",
    expectedUserId: input.user.id,
    expiresAtMs: nowMs + PASSKEY_CHALLENGE_TTL_MS,
    consumedAtMs: null,
  });

  const existing = input.store.listPasskeysByUser(input.user.id);

  return {
    challenge,
    rp: { id: input.rpId, name: "eventos.now" },
    user: {
      id: input.user.id,
      name: input.user.email ?? input.user.id,
      displayName: input.user.fullName,
    },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 }, // ES256
      { type: "public-key", alg: -8 }, // EdDSA
    ],
    excludeCredentials: existing.map((pk) => ({
      id: pk.credentialId,
      type: "public-key",
    })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "preferred",
    },
    timeout: 60_000,
  };
}

export async function verifyAndStorePasskeyRegistration(input: {
  readonly store: AuthStore;
  readonly user: AuthUser;
  readonly payload: PasskeyRegistrationVerifyInput;
  readonly environment: string;
  readonly extraAllowedOrigins?: readonly string[] | undefined;
  readonly nowMs?: number | undefined;
}): Promise<
  | { readonly ok: true; readonly passkey: PasskeyRecord }
  | { readonly ok: false; readonly status: 400 | 401 | 403 | 409; readonly code: string; readonly message: string }
> {
  const nowMs = input.nowMs ?? Date.now();
  const clientData = parseClientDataJson(input.payload.clientDataJSON);
  if (!clientData || clientData.type !== "webauthn.create" || clientData.crossOrigin) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_CLIENT_DATA",
      message: "Datos de registro WebAuthn inválidos.",
    };
  }
  if (!isAllowedOrigin(clientData.origin, input.environment, input.extraAllowedOrigins)) {
    return {
      ok: false,
      status: 403,
      code: "WEBAUTHN_ORIGIN_MISMATCH",
      message: "Origen no autorizado para registrar Passkey.",
    };
  }

  const challengeRecord = input.store.consumePasskeyChallengeAtomically(clientData.challenge, nowMs);
  if (
    !challengeRecord ||
    challengeRecord.mode !== "register" ||
    challengeRecord.expectedUserId !== input.user.id
  ) {
    return {
      ok: false,
      status: 401,
      code: "WEBAUTHN_CHALLENGE_INVALID",
      message: "El reto de registro de Passkey expiró o no pertenece a tu sesión.",
    };
  }

  const credentialId = input.payload.credentialId.trim();
  if (!BASE64URL_CREDENTIAL_ID_RE.test(credentialId)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "credentialId inválido.",
    };
  }

  if (input.store.getPasskeyByCredentialId(credentialId)) {
    return {
      ok: false,
      status: 409,
      code: "PASSKEY_ALREADY_REGISTERED",
      message: "Esta Passkey ya se encuentra registrada.",
    };
  }

  // Exigir authenticatorData (directo o extraído de attestationObject CBOR); jamás confiar en SPKI suelto sin atestación
  let authDataBytes: Uint8Array | null = null;
  if (input.payload.attestationObject !== undefined) {
    authDataBytes = extractAuthDataFromAttestationObject(input.payload.attestationObject);
    if (!authDataBytes) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "attestationObject CBOR inválido o sin authenticatorData.",
      };
    }
  }
  if (input.payload.authenticatorData !== undefined) {
    const directAuthData = decodeBase64UrlFlexible(input.payload.authenticatorData);
    if (!directAuthData || directAuthData.byteLength < 55) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "authenticatorData inválido o incompleto para registro de Passkey.",
      };
    }
    if (
      authDataBytes &&
      (authDataBytes.byteLength !== directAuthData.byteLength ||
        !timingSafeEqualFixedBytes(authDataBytes, directAuthData))
    ) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "authenticatorData no coincide con attestationObject.",
      };
    }
    authDataBytes = directAuthData;
  }
  if (!authDataBytes || authDataBytes.byteLength < 55) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "Se requiere authenticatorData o attestationObject válido para registrar la Passkey.",
    };
  }

  // 1. Verificar rpIdHash === SHA-256(rpId) en tiempo constante
  const expectedRpIdHash = await sha256Bytes(challengeRecord.rpId);
  const actualRpIdHash = authDataBytes.subarray(0, 32);
  if (!timingSafeEqualFixedBytes(actualRpIdHash, expectedRpIdHash)) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_RP_ID_MISMATCH",
      message: "El rpIdHash de authenticatorData no coincide con el Relying Party.",
    };
  }

  // 2. Verificar flags UP (0x01) y AT (0x40 - Attested Credential Data presente)
  const flags = authDataBytes[32] ?? 0;
  if ((flags & FLAG_UP) === 0 || (flags & FLAG_AT) === 0) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "authenticatorData debe incluir flags UP y AT (attestedCredentialData).",
    };
  }

  const signCountView = new DataView(
    authDataBytes.buffer,
    authDataBytes.byteOffset + 33,
    4,
  );
  const initialCounter = signCountView.getUint32(0, false);

  // 3. Parsear attestedCredentialData: 16B AAGUID + 2B credIdLen + credId + CBOR COSE_Key
  const credIdLen = (authDataBytes[53]! << 8) | authDataBytes[54]!;
  const credIdEnd = 55 + credIdLen;
  if (credIdLen === 0 || credIdLen > 1023 || credIdEnd >= authDataBytes.byteLength) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "Longitud de credentialId inválida dentro de attestedCredentialData.",
    };
  }

  const attestedCredIdBytes = authDataBytes.subarray(55, credIdEnd);
  const expectedCredIdBytes = decodeBase64UrlFlexible(credentialId);
  if (
    !expectedCredIdBytes ||
    attestedCredIdBytes.byteLength !== expectedCredIdBytes.byteLength ||
    !timingSafeEqualFixedBytes(attestedCredIdBytes, expectedCredIdBytes)
  ) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "El credentialId en attestedCredentialData no coincide con la credencial declarada.",
    };
  }

  const coseDecoded = decodeCborItem(authDataBytes, credIdEnd);
  if (!coseDecoded || !(coseDecoded.value instanceof Map)) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "Llave pública COSE malformada en attestedCredentialData.",
    };
  }

  if ((flags & FLAG_ED) === 0) {
    if (coseDecoded.nextOffset !== authDataBytes.byteLength) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "authenticatorData contiene bytes sobrantes no autorizados sin flag ED.",
      };
    }
  } else {
    const extDecoded = decodeCborItem(authDataBytes, coseDecoded.nextOffset);
    if (!extDecoded || !(extDecoded.value instanceof Map) || extDecoded.nextOffset !== authDataBytes.byteLength) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "Extensiones CBOR inválidas en authenticatorData.",
      };
    }
  }

  const derivedKey = await deriveSpkiFromCosePublicKey(coseDecoded.value);
  if (!derivedKey || derivedKey.algorithm !== input.payload.algorithm) {
    return {
      ok: false,
      status: 400,
      code: "WEBAUTHN_INVALID_AUTH_DATA",
      message: "La llave COSE en authenticatorData no es válida o no coincide con el algoritmo declarado.",
    };
  }

  const derivedSpkiB64Url = encodeBase64Url(derivedKey.spkiBytes);
  if (input.payload.publicKeySpkiB64Url !== undefined) {
    const providedSpkiBytes = decodeBase64UrlFlexible(input.payload.publicKeySpkiB64Url);
    if (
      !providedSpkiBytes ||
      providedSpkiBytes.byteLength !== derivedKey.spkiBytes.byteLength ||
      !timingSafeEqualFixedBytes(providedSpkiBytes, derivedKey.spkiBytes)
    ) {
      return {
        ok: false,
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
        message: "La llave SPKI proporcionada no coincide con la llave COSE atestada en authenticatorData.",
      };
    }
  }

  const spkiValid = await validateWebAuthnPublicKeySpki(derivedKey.algorithm, derivedSpkiB64Url);
  if (!spkiValid) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Llave pública SPKI inválida o incompatible con el algoritmo declarado.",
    };
  }

  const passkey = input.store.savePasskey({
    id: generateUuidV7(nowMs),
    userId: input.user.id,
    credentialId,
    publicKeySpkiB64Url: derivedSpkiB64Url,
    algorithm: derivedKey.algorithm,
    counter: initialCounter,
    deviceType: input.payload.deviceType ?? "multiDevice",
    backedUp: input.payload.backedUp ?? true,
    transports: input.payload.transports ?? ["internal"],
    name: input.payload.name?.trim().slice(0, 80) || "Passkey",
    createdAt: new Date(nowMs).toISOString(),
  });

  return { ok: true, passkey };
}
