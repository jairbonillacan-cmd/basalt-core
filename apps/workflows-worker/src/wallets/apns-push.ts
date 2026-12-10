/**
 * F2-003 (🟡 Tier Amarillo) — APNs Push Updates (`ES256` JWT) y revocación unificada de Wallets (RF-06, ADR-009).
 *
 * 100% WebCrypto nativo y 0 dependencias npm externas:
 * - Genera JWT de proveedor APNs `ES256` (`alg: "ES256"`, `kid`, `iss`, `iat`) vía ECDSA P-256 SHA-256.
 * - Envía notificación silenciosa `{}` (`apns-push-type: background`, `apns-topic: passTypeIdentifier`,
 *   `apns-priority: 5`, `AbortSignal.timeout(8_000)`) para actualizar pases Apple Wallet inmediatamente
 *   al revocar o transferir un boleto (`voided: true`).
 * - Fail-closed en producción si falta configuración APNs; degradación/reintentos estructurados
 *   en errores transitorios (`429`/`5xx`/red) y detección de tokens caducos (`410`/BadDeviceToken).
 * - Prohibición absoluta de fugas de tokens, JWTs, llaves privadas o PII en logs JSON estructurados.
 */

import { decodeBase64UrlStrict, encodeBase64Url, isValidUuid } from "@eventos/ticketing-domain";
import {
  DEFAULT_APPLE_PASS_TYPE_ID,
  buildSignedApplePkpass,
  importPkpassPrivateKey,
  type ApplePkpassInput,
  type SignedApplePkpassBundle,
} from "./apple-pkpass";
import {
  buildGoogleWalletEventTicketClass,
  buildGoogleWalletEventTicketObject,
  createGoogleWalletSaveJwt,
  type GoogleWalletEventClassInput,
  type GoogleWalletEventTicketObject,
  type SignedGoogleWalletSaveLink,
} from "./google-wallet";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export const APNS_PRODUCTION_ORIGIN = "https://api.push.apple.com";
export const APNS_SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com";
export const DEFAULT_APNS_TIMEOUT_MS = 8_000;

const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 8_000;
const MAX_RETRIES_LIMIT = 4;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 150;
const APNS_JWT_MAX_AGE_SECONDS = 3_000; // Apple exige rotar < 60 min (3600s); 50 min margen seguro

const KEY_ID_RE = /^[A-Z0-9]{10}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const PASS_TYPE_ID_RE = /^pass\.[a-zA-Z0-9][a-zA-Z0-9.-]{2,120}$/;
const DEVICE_PUSH_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const COLLAPSE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

type ApnsFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Subconjunto tipado de bindings opcionales (evita declarar `interface Env` manual, ADR-010). */
interface ApnsPushEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly APNS_KEY_ID?: string | undefined;
  readonly APNS_TEAM_ID?: string | undefined;
  readonly APNS_PRIVATE_KEY_PKCS8_B64URL?: string | undefined;
  readonly APPLE_PASS_TYPE_ID?: string | undefined;
  readonly APNS_USE_SANDBOX?: string | undefined;
}

interface ApnsProviderCredentials {
  readonly keyId: string;
  readonly teamId: string;
  readonly passTypeIdentifier: string;
  readonly privateKey: CryptoKey;
  readonly useSandbox?: boolean | undefined;
}

interface ApnsJwtHeader {
  readonly alg: "ES256";
  readonly kid: string;
}

interface ApnsJwtClaims {
  readonly iss: string;
  readonly iat: number;
}

export type VerifyApnsJwtResult =
  | {
      readonly ok: true;
      readonly header: ApnsJwtHeader;
      readonly claims: ApnsJwtClaims;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "malformed_jwt"
        | "invalid_header"
        | "invalid_signature"
        | "invalid_claims"
        | "expired";
    };

interface ApnsDeliveryResult {
  readonly deviceIndex: number;
  readonly delivered: boolean;
  readonly status:
    | "sent"
    | "unregistered_device"
    | "degraded_retryable"
    | "rejected"
    | "invalid_device_token"
    | "fail_closed_unconfigured"
    | "skipped_unconfigured";
  readonly httpStatus: number | null;
  readonly apnsId: string | null;
  readonly apnsReason: string | null;
  readonly retryable: boolean;
  readonly shouldPruneDevice: boolean;
  readonly attempts: number;
}

export interface SendApnsPassUpdatesInput {
  readonly serialNumber: string;
  readonly ticketId?: string | undefined;
  readonly devicePushTokens: readonly string[];
  readonly env?: ApnsPushEnv | Env | undefined;
  readonly credentials?: ApnsProviderCredentials | undefined;
  readonly fetchImpl?: ApnsFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

export interface SendApnsPassUpdatesSummary {
  readonly ok: boolean;
  readonly status: "sent" | "partial" | "degraded" | "no_devices" | "fail_closed_unconfigured" | "skipped_unconfigured";
  readonly failClosed: boolean;
  readonly serialNumber: string;
  readonly passTypeIdentifier: string;
  readonly totalDevices: number;
  readonly sentCount: number;
  readonly failedCount: number;
  readonly pruneIndices: readonly number[];
  readonly results: readonly ApnsDeliveryResult[];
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

function readEnvString(env: ApnsPushEnv | Env | undefined, key: keyof ApnsPushEnv): string | undefined {
  if (!env) return undefined;
  const val: unknown = Reflect.get(env, key);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_APNS_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function clampRetries(maxRetries?: number): number {
  if (typeof maxRetries !== "number" || !Number.isFinite(maxRetries)) {
    return DEFAULT_MAX_RETRIES;
  }
  return Math.max(0, Math.min(MAX_RETRIES_LIMIT, Math.trunc(maxRetries)));
}

function emitSafeApnsLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly serialNumber: string;
    readonly ticketId?: string | undefined;
    readonly passTypeIdentifier?: string | undefined;
    readonly status: string;
    readonly totalDevices?: number | undefined;
    readonly sentCount?: number | undefined;
    readonly failedCount?: number | undefined;
    readonly pruneCount?: number | undefined;
    readonly httpStatus?: number | null | undefined;
    readonly apnsReason?: string | null | undefined;
    readonly retryable?: boolean | undefined;
  },
): void {
  // Jamás emitir devicePushToken, JWT, llave privada, authorizationToken ni PII (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "wallets.apns",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

/**
 * Genera el JWT de proveedor APNs con firma `ES256` (`ECDSA P-256 SHA-256`) 100% WebCrypto.
 */
export async function createApnsProviderJwt(input: {
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKey: CryptoKey;
  readonly nowMs?: number | undefined;
}): Promise<string> {
  const keyId = input.keyId.trim();
  const teamId = input.teamId.trim();
  if (!KEY_ID_RE.test(keyId)) {
    throw new RangeError("APNs keyId inválido (se requieren 10 caracteres A-Z0-9).");
  }
  if (!TEAM_ID_RE.test(teamId)) {
    throw new RangeError("APNs teamId inválido (se requieren 10 caracteres A-Z0-9).");
  }

  const header: ApnsJwtHeader = { alg: "ES256", kid: keyId };
  const claims: ApnsJwtClaims = {
    iss: teamId,
    iat: Math.floor((input.nowMs ?? Date.now()) / 1000),
  };

  const headerB64 = encodeBase64Url(utf8Encode(JSON.stringify(header)));
  const claimsB64 = encodeBase64Url(utf8Encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${claimsB64}`;

  const sigBuf = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    utf8Encode(signingInput),
  );
  return `${signingInput}.${encodeBase64Url(new Uint8Array(sigBuf))}`;
}

/**
 * Verifica criptográficamente un JWT de proveedor APNs `ES256` contra su llave pública P-256.
 */
export async function verifyApnsProviderJwt(
  jwt: string,
  publicKey: CryptoKey,
  options: {
    readonly expectedKeyId?: string | undefined;
    readonly expectedTeamId?: string | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): Promise<VerifyApnsJwtResult> {
  const parts = jwt.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { ok: false, reason: "malformed_jwt" };
  }

  const [headerB64, claimsB64, sigB64] = parts as [string, string, string];
  const headerBytes = decodeBase64UrlStrict(headerB64);
  const claimsBytes = decodeBase64UrlStrict(claimsB64);
  const sigBytes = decodeBase64UrlStrict(sigB64);
  if (!headerBytes || !claimsBytes || !sigBytes || sigBytes.byteLength !== 64) {
    return { ok: false, reason: "malformed_jwt" };
  }

  const headerText = utf8DecodeStrict(headerBytes);
  const claimsText = utf8DecodeStrict(claimsBytes);
  if (!headerText || !claimsText) {
    return { ok: false, reason: "malformed_jwt" };
  }

  let parsedHeader: unknown;
  let parsedClaims: unknown;
  try {
    parsedHeader = JSON.parse(headerText);
    parsedClaims = JSON.parse(claimsText);
  } catch {
    return { ok: false, reason: "malformed_jwt" };
  }

  if (!parsedHeader || typeof parsedHeader !== "object" || Array.isArray(parsedHeader)) {
    return { ok: false, reason: "invalid_header" };
  }

  const alg: unknown = Reflect.get(parsedHeader, "alg");
  const kid: unknown = Reflect.get(parsedHeader, "kid");
  if (alg !== "ES256" || typeof kid !== "string" || !KEY_ID_RE.test(kid)) {
    return { ok: false, reason: "invalid_header" };
  }
  if (options.expectedKeyId && kid !== options.expectedKeyId) {
    return { ok: false, reason: "invalid_header" };
  }

  let validSig: boolean;
  try {
    validSig = await globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      toArrayBufferCopy(sigBytes),
      utf8Encode(`${headerB64}.${claimsB64}`),
    );
  } catch {
    validSig = false;
  }

  if (!validSig) {
    return { ok: false, reason: "invalid_signature" };
  }

  if (!parsedClaims || typeof parsedClaims !== "object" || Array.isArray(parsedClaims)) {
    return { ok: false, reason: "invalid_claims" };
  }

  const iss: unknown = Reflect.get(parsedClaims, "iss");
  const iat: unknown = Reflect.get(parsedClaims, "iat");
  if (typeof iss !== "string" || !TEAM_ID_RE.test(iss)) {
    return { ok: false, reason: "invalid_claims" };
  }
  if (options.expectedTeamId && iss !== options.expectedTeamId) {
    return { ok: false, reason: "invalid_claims" };
  }
  if (typeof iat !== "number" || !Number.isSafeInteger(iat) || iat <= 0) {
    return { ok: false, reason: "invalid_claims" };
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (nowSec - iat > APNS_JWT_MAX_AGE_SECONDS || iat - nowSec > 300) {
    return { ok: false, reason: "expired" };
  }

  return {
    ok: true,
    header: { alg: "ES256", kid },
    claims: { iss, iat },
  };
}

async function resolveApnsCredentials(
  env: ApnsPushEnv | Env | undefined,
  injected: ApnsProviderCredentials | undefined,
): Promise<
  | { readonly kind: "ready"; readonly credentials: ApnsProviderCredentials }
  | { readonly kind: "fail_closed"; readonly passTypeIdentifier: string }
  | { readonly kind: "skip_dev"; readonly passTypeIdentifier: string }
> {
  if (injected) {
    return { kind: "ready", credentials: injected };
  }

  const environment = readEnvString(env, "ENVIRONMENT") ?? "production";
  const isLocalDev = environment === "development" || environment === "test";
  const keyId = readEnvString(env, "APNS_KEY_ID");
  const teamId = readEnvString(env, "APNS_TEAM_ID");
  const privateKeyB64 = readEnvString(env, "APNS_PRIVATE_KEY_PKCS8_B64URL");
  const passTypeIdentifier =
    readEnvString(env, "APPLE_PASS_TYPE_ID") ?? DEFAULT_APPLE_PASS_TYPE_ID;
  const useSandbox = readEnvString(env, "APNS_USE_SANDBOX") === "true";

  if (!keyId || !teamId || !privateKeyB64 || !KEY_ID_RE.test(keyId) || !TEAM_ID_RE.test(teamId)) {
    return isLocalDev
      ? { kind: "skip_dev", passTypeIdentifier }
      : { kind: "fail_closed", passTypeIdentifier };
  }

  try {
    const privateKey = await importPkpassPrivateKey(privateKeyB64);
    return {
      kind: "ready",
      credentials: {
        keyId,
        teamId,
        passTypeIdentifier,
        privateKey,
        useSandbox,
      },
    };
  } catch {
    return isLocalDev
      ? { kind: "skip_dev", passTypeIdentifier }
      : { kind: "fail_closed", passTypeIdentifier };
  }
}

async function parseApnsErrorReason(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const reason: unknown = Reflect.get(body, "reason");
      if (typeof reason === "string" && reason.trim().length > 0 && reason.length <= 64) {
        return reason.trim();
      }
    }
  } catch {
    // Respuesta sin cuerpo JSON estructurado
  }
  return null;
}

async function sendSingleApnsNotification(input: {
  readonly deviceIndex: number;
  readonly devicePushToken: string;
  readonly serialNumber: string;
  readonly passTypeIdentifier: string;
  readonly jwt: string;
  readonly origin: string;
  readonly fetchImpl: ApnsFetchLike;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
}): Promise<ApnsDeliveryResult> {
  const token = input.devicePushToken.trim();
  if (!DEVICE_PUSH_TOKEN_RE.test(token)) {
    return {
      deviceIndex: input.deviceIndex,
      delivered: false,
      status: "invalid_device_token",
      httpStatus: null,
      apnsId: null,
      apnsReason: "InvalidDeviceTokenFormat",
      retryable: false,
      shouldPruneDevice: true,
      attempts: 0,
    };
  }

  const endpoint = `${input.origin}/3/device/${token}`;
  const headers: Record<string, string> = {
    authorization: `bearer ${input.jwt}`,
    "apns-push-type": "background",
    "apns-topic": input.passTypeIdentifier,
    "apns-priority": "5",
    "content-type": "application/json",
  };
  if (COLLAPSE_ID_RE.test(input.serialNumber)) {
    headers["apns-collapse-id"] = input.serialNumber;
  }

  let attempts = 0;
  let lastHttpStatus: number | null = null;
  let lastReason: string | null = null;

  for (let attempt = 0; attempt <= input.maxRetries; attempt += 1) {
    attempts += 1;
    let response: Response;
    try {
      response = await input.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(input.timeoutMs),
      });
    } catch (err) {
      lastHttpStatus = null;
      lastReason =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
          ? "Timeout"
          : "NetworkError";
      if (attempt < input.maxRetries) {
        if (input.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, input.retryDelayMs * (attempt + 1)));
        }
        continue;
      }
      return {
        deviceIndex: input.deviceIndex,
        delivered: false,
        status: "degraded_retryable",
        httpStatus: null,
        apnsId: null,
        apnsReason: lastReason,
        retryable: true,
        shouldPruneDevice: false,
        attempts,
      };
    }

    lastHttpStatus = response.status;
    const apnsId = response.headers.get("apns-id");

    if (response.status === 200) {
      return {
        deviceIndex: input.deviceIndex,
        delivered: true,
        status: "sent",
        httpStatus: 200,
        apnsId,
        apnsReason: null,
        retryable: false,
        shouldPruneDevice: false,
        attempts,
      };
    }

    lastReason = await parseApnsErrorReason(response);

    if (
      response.status === 410 ||
      (response.status === 400 &&
        (lastReason === "BadDeviceToken" || lastReason === "Unregistered"))
    ) {
      return {
        deviceIndex: input.deviceIndex,
        delivered: false,
        status: "unregistered_device",
        httpStatus: response.status,
        apnsId,
        apnsReason: lastReason ?? "Unregistered",
        retryable: false,
        shouldPruneDevice: true,
        attempts,
      };
    }

    const isRetryable = response.status === 429 || response.status >= 500;
    if (isRetryable && attempt < input.maxRetries) {
      if (input.retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, input.retryDelayMs * (attempt + 1)));
      }
      continue;
    }

    return {
      deviceIndex: input.deviceIndex,
      delivered: false,
      status: isRetryable ? "degraded_retryable" : "rejected",
      httpStatus: response.status,
      apnsId,
      apnsReason: lastReason,
      retryable: isRetryable,
      shouldPruneDevice: false,
      attempts,
    };
  }

  return {
    deviceIndex: input.deviceIndex,
    delivered: false,
    status: "degraded_retryable",
    httpStatus: lastHttpStatus,
    apnsId: null,
    apnsReason: lastReason,
    retryable: true,
    shouldPruneDevice: false,
    attempts,
  };
}

/**
 * Envía pushes APNs silenciosos `{}` a todos los dispositivos Apple Wallet registrados para un pase.
 */
export async function sendApnsPassUpdates(
  input: SendApnsPassUpdatesInput,
): Promise<SendApnsPassUpdatesSummary> {
  const serialNumber = input.serialNumber.trim();
  if (serialNumber.length === 0) {
    throw new RangeError("serialNumber es obligatorio para APNs push update.");
  }

  const resolved = await resolveApnsCredentials(input.env, input.credentials);
  if (resolved.kind === "fail_closed") {
    emitSafeApnsLog("warn", {
      event: "apns.push.fail_closed_unconfigured",
      serialNumber,
      ticketId: input.ticketId,
      passTypeIdentifier: resolved.passTypeIdentifier,
      status: "fail_closed_unconfigured",
      totalDevices: input.devicePushTokens.length,
      retryable: false,
    });
    return {
      ok: false,
      status: "fail_closed_unconfigured",
      failClosed: true,
      serialNumber,
      passTypeIdentifier: resolved.passTypeIdentifier,
      totalDevices: input.devicePushTokens.length,
      sentCount: 0,
      failedCount: input.devicePushTokens.length,
      pruneIndices: [],
      results: input.devicePushTokens.map((_token, deviceIndex) => ({
        deviceIndex,
        delivered: false,
        status: "fail_closed_unconfigured",
        httpStatus: null,
        apnsId: null,
        apnsReason: "APNS_CONFIG_MISSING",
        retryable: false,
        shouldPruneDevice: false,
        attempts: 0,
      })),
    };
  }

  if (resolved.kind === "skip_dev") {
    emitSafeApnsLog("info", {
      event: "apns.push.skipped_unconfigured_dev",
      serialNumber,
      ticketId: input.ticketId,
      passTypeIdentifier: resolved.passTypeIdentifier,
      status: "skipped_unconfigured",
      totalDevices: input.devicePushTokens.length,
    });
    return {
      ok: true,
      status: "skipped_unconfigured",
      failClosed: false,
      serialNumber,
      passTypeIdentifier: resolved.passTypeIdentifier,
      totalDevices: input.devicePushTokens.length,
      sentCount: 0,
      failedCount: 0,
      pruneIndices: [],
      results: input.devicePushTokens.map((_token, deviceIndex) => ({
        deviceIndex,
        delivered: false,
        status: "skipped_unconfigured",
        httpStatus: null,
        apnsId: null,
        apnsReason: null,
        retryable: false,
        shouldPruneDevice: false,
        attempts: 0,
      })),
    };
  }

  const { credentials } = resolved;
  if (!PASS_TYPE_ID_RE.test(credentials.passTypeIdentifier)) {
    throw new RangeError("passTypeIdentifier inválido para APNs topic.");
  }

  if (input.devicePushTokens.length === 0) {
    return {
      ok: true,
      status: "no_devices",
      failClosed: false,
      serialNumber,
      passTypeIdentifier: credentials.passTypeIdentifier,
      totalDevices: 0,
      sentCount: 0,
      failedCount: 0,
      pruneIndices: [],
      results: [],
    };
  }

  const nowMs = input.now ? input.now() : Date.now();
  const jwt = await createApnsProviderJwt({
    keyId: credentials.keyId,
    teamId: credentials.teamId,
    privateKey: credentials.privateKey,
    nowMs,
  });

  const origin = credentials.useSandbox ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = clampTimeoutMs(input.timeoutMs);
  const maxRetries = clampRetries(input.maxRetries);
  const retryDelayMs =
    typeof input.retryDelayMs === "number" && Number.isFinite(input.retryDelayMs) && input.retryDelayMs >= 0
      ? Math.min(2_000, Math.trunc(input.retryDelayMs))
      : DEFAULT_RETRY_DELAY_MS;

  const results = await Promise.all(
    input.devicePushTokens.map((devicePushToken, deviceIndex) =>
      sendSingleApnsNotification({
        deviceIndex,
        devicePushToken,
        serialNumber,
        passTypeIdentifier: credentials.passTypeIdentifier,
        jwt,
        origin,
        fetchImpl,
        timeoutMs,
        maxRetries,
        retryDelayMs,
      }),
    ),
  );

  const sentCount = results.filter((r) => r.delivered).length;
  const failedCount = results.length - sentCount;
  const pruneIndices = results.filter((r) => r.shouldPruneDevice).map((r) => r.deviceIndex);
  const status =
    failedCount === 0 ? "sent" : sentCount > 0 ? "partial" : "degraded";

  emitSafeApnsLog(failedCount > 0 ? "warn" : "info", {
    event: "apns.push.batch_completed",
    serialNumber,
    ticketId: input.ticketId,
    passTypeIdentifier: credentials.passTypeIdentifier,
    status,
    totalDevices: results.length,
    sentCount,
    failedCount,
    pruneCount: pruneIndices.length,
  });

  return {
    ok: failedCount === 0,
    status,
    failClosed: false,
    serialNumber,
    passTypeIdentifier: credentials.passTypeIdentifier,
    totalDevices: results.length,
    sentCount,
    failedCount,
    pruneIndices,
    results,
  };
}

export interface RevokeWalletTicketInput {
  readonly ticketId: string;
  readonly reason: "refund" | "event_cancelled" | "chargeback_dispute" | "transfer";
  readonly applePassInput: Omit<ApplePkpassInput, "voided">;
  readonly appleSigningPrivateKey: CryptoKey;
  readonly googleIssuerId: string;
  readonly googleClassSuffix: string;
  readonly googleObjectSuffix: string;
  readonly googleIssuerEmail: string;
  readonly googleSigningPrivateKey: CryptoKey;
  readonly googleEventClassInput?: Omit<GoogleWalletEventClassInput, "issuerId" | "classSuffix"> | undefined;
  readonly googleOrigins?: readonly string[] | undefined;
  readonly seatLabel?: string | null | undefined;
  readonly devicePushTokens: readonly string[];
  readonly env?: ApnsPushEnv | Env | undefined;
  readonly apnsCredentials?: ApnsProviderCredentials | undefined;
  readonly fetchImpl?: ApnsFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

export interface RevokedWalletTicketUpdateResult {
  readonly ticketId: string;
  readonly reason: RevokeWalletTicketInput["reason"];
  readonly revokedAtIso: string;
  readonly applePkpass: SignedApplePkpassBundle;
  readonly googleObject: GoogleWalletEventTicketObject;
  readonly googleSaveLink: SignedGoogleWalletSaveLink;
  readonly apnsSummary: SendApnsPassUpdatesSummary;
}

/**
 * Orquestador de revocación de Wallets Nativos (RF-06 / RF-07 / ADR-009):
 * 1. Re-emite `.pkpass` firmado con `voided: true`.
 * 2. Genera `EventTicketObject` de Google Wallet con `state: "INACTIVE"` y JWT firmado.
 * 3. Dispara push APNs `ES256` vacío `{}` a todos los dispositivos Apple Wallet registrados.
 */
export async function notifyWalletTicketRevoked(
  input: RevokeWalletTicketInput,
): Promise<RevokedWalletTicketUpdateResult> {
  if (!isValidUuid(input.ticketId)) {
    throw new RangeError("INVALID_TICKET_ID: ticketId debe ser UUID válido.");
  }

  const nowMs = input.now ? input.now() : Date.now();
  const revokedAtIso = new Date(nowMs).toISOString();

  const applePkpass = await buildSignedApplePkpass(
    {
      ...input.applePassInput,
      voided: true,
      timestampMs: nowMs,
    },
    input.appleSigningPrivateKey,
  );

  const googleClass = input.googleEventClassInput
    ? buildGoogleWalletEventTicketClass({
        issuerId: input.googleIssuerId,
        classSuffix: input.googleClassSuffix,
        ...input.googleEventClassInput,
      })
    : undefined;

  const googleObject = buildGoogleWalletEventTicketObject({
    issuerId: input.googleIssuerId,
    classSuffix: input.googleClassSuffix,
    objectSuffix: input.googleObjectSuffix,
    state: "INACTIVE",
    qrPayload: input.applePassInput.qrPayload,
    ticketHolderName: input.applePassInput.holderName,
    ticketNumber: input.applePassInput.serialNumber,
    tierName: input.applePassInput.tierName,
    orderCode: input.applePassInput.orderCode,
    seat: input.seatLabel ?? input.applePassInput.seatLabel,
  });

  const googleSaveLink = await createGoogleWalletSaveJwt({
    issuerEmail: input.googleIssuerEmail,
    origins: input.googleOrigins,
    eventTicketClass: googleClass,
    eventTicketObject: googleObject,
    privateKey: input.googleSigningPrivateKey,
    nowMs,
  });

  const apnsSummary = await sendApnsPassUpdates({
    serialNumber: input.applePassInput.serialNumber,
    ticketId: input.ticketId,
    devicePushTokens: input.devicePushTokens,
    env: input.env,
    credentials: input.apnsCredentials,
    fetchImpl: input.fetchImpl,
    now: () => nowMs,
    timeoutMs: input.timeoutMs,
    maxRetries: input.maxRetries,
    retryDelayMs: input.retryDelayMs,
  });

  return {
    ticketId: input.ticketId,
    reason: input.reason,
    revokedAtIso,
    applePkpass,
    googleObject,
    googleSaveLink,
    apnsSummary,
  };
}
