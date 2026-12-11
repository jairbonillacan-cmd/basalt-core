/**
 * F1-003 (🔴 Tier Rojo) — Cliente liviano WebAuthn (Passkeys Conditional, Modal, Immediate UI, Signal API)
 * y WebOTP (`OTPCredential`) para `apps/web-storefront`.
 *
 * Cumple `modern-web-guidance` (`passkey-authentication`, `quick-sign-ins`, `sms-otp-form`) y ADR-006:
 * - Usa `PublicKeyCredential.getClientCapabilities()`, `parseRequestOptionsFromJSON()`, `toJSON()` y
 *   `signalUnknownCredential()` con fallbacks livianos 0-dependencias para respetar presupuesto JS (`<= 60 KB` gzip).
 * - JAMÁS deriva `rpId` de `window.location.hostname`: siempre pasa el `publicKey.rpId` recibido del servidor.
 * - `attemptImmediateQuickSignIn` (`uiMode: "immediate"`) está pensado exclusivamente para flujos contextuales
 *   (header/checkout), jamás para `/login` ni step-up reauth, y nunca envía `signal` ni `allowCredentials` no vacío.
 */

export interface PasskeyClientCapabilities {
  readonly supported: boolean;
  readonly conditionalGet: boolean;
  readonly immediateGet: boolean;
}

export interface ServerPasskeyRequestOptionsJson {
  readonly challenge: string;
  readonly rpId: string;
  readonly timeout?: number | undefined;
  readonly userVerification?: UserVerificationRequirement | undefined;
  readonly allowCredentials?: ReadonlyArray<{
    readonly id: string;
    readonly type: "public-key";
    readonly transports?: readonly AuthenticatorTransport[] | undefined;
  }> | undefined;
}

export interface SerializedPasskeyAssertion {
  readonly id: string;
  readonly rawId: string;
  readonly type: "public-key";
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle: string | null;
  };
}

export interface AuthSessionSuccessPayload {
  readonly authenticated: true;
  readonly user: {
    readonly id: string;
    readonly fullName: string;
    readonly email: string | null;
    readonly emailVerified: boolean;
    readonly avatarUrl: string | null;
  };
  readonly reconciledOrdersCount?: number | undefined;
  readonly reconciledTicketsCount?: number | undefined;
}

type SignalUnknownCredentialFn = (input: {
  readonly rpId: string;
  readonly credentialId: string;
}) => Promise<void>;

interface ImmediateCredentialRequestOptions extends CredentialRequestOptions {
  readonly uiMode?: "immediate";
  readonly password?: boolean;
}

interface WebOtpCredentialRequestOptions extends CredentialRequestOptions {
  readonly otp: { readonly transport: readonly ["sms"] };
}

function toLibDomRequestOptionsJson(
  json: ServerPasskeyRequestOptionsJson,
): PublicKeyCredentialRequestOptionsJSON {
  const out: PublicKeyCredentialRequestOptionsJSON = {
    challenge: json.challenge,
    rpId: json.rpId,
  };
  if (json.timeout !== undefined) out.timeout = json.timeout;
  if (json.userVerification !== undefined) out.userVerification = json.userVerification;
  if (json.allowCredentials !== undefined) {
    out.allowCredentials = json.allowCredentials.map((item) => {
      const desc: PublicKeyCredentialDescriptorJSON = {
        id: item.id,
        type: item.type,
      };
      if (item.transports !== undefined) {
        desc.transports = [...item.transports];
      }
      return desc;
    });
  }
  return out;
}

function encodeBase64UrlClient(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlClient(input: string): Uint8Array<ArrayBuffer> {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (base64.length % 4)) % 4;
  const binary = atob(base64 + "=".repeat(padLen));
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function getPublicKeyCredentialApi(): typeof PublicKeyCredential | null {
  if (typeof window === "undefined" || typeof window.PublicKeyCredential === "undefined") {
    return null;
  }
  return window.PublicKeyCredential;
}

export function sanitizeClientRedirectPath(raw: string | null | undefined): string {
  if (!raw) return "/tickets";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n\t]/.test(trimmed)
  ) {
    return "/tickets";
  }
  return trimmed;
}

function resolveAllowedStudioOriginForCurrentHost(): string | null {
  if (typeof window === "undefined") return "https://studio.eventos.now";
  const host = window.location.hostname.toLowerCase();
  if (host === "staging.eventos.now") return "https://studio-staging.eventos.now";
  if (host === "eventos.now" || host === "www.eventos.now") return "https://studio.eventos.now";
  return null;
}

/**
 * Permite redirigir únicamente a rutas relativas del Storefront o al origen
 * de Promoter Studio del MISMO entorno (jamás cruzar prod -> staging ni aceptar
 * userinfo `user:pass@host`, `javascript:`, `data:` o CRLF).
 */
export function sanitizePostLoginDestination(raw: string | null | undefined): string {
  if (!raw) return "/tickets";
  const trimmed = raw.trim();
  if (/[\r\n\t]/.test(trimmed)) return "/tickets";
  if (trimmed.startsWith("/")) {
    return sanitizeClientRedirectPath(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username !== "" || parsed.password !== "") {
      return "/tickets";
    }
    const allowedOrigin = resolveAllowedStudioOriginForCurrentHost();
    const isSameEnvStudio =
      allowedOrigin !== null && parsed.protocol === "https:" && parsed.origin === allowedOrigin;
    const isDevLocalStudio =
      Boolean(import.meta.env.DEV) &&
      typeof window !== "undefined" &&
      (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      (parsed.port === "3001" || parsed.port === "3011" || parsed.port === "13011");
    if (isSameEnvStudio || isDevLocalStudio) {
      return `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // URL inválida: degradar de forma segura a /tickets
  }
  return "/tickets";
}

export async function getPasskeyClientCapabilities(): Promise<PasskeyClientCapabilities> {
  const pkc = getPublicKeyCredentialApi();
  if (!pkc || typeof navigator === "undefined" || !navigator.credentials) {
    return { supported: false, conditionalGet: false, immediateGet: false };
  }

  try {
    if (typeof pkc.getClientCapabilities === "function") {
      const caps = await pkc.getClientCapabilities();
      return {
        supported: true,
        conditionalGet: Boolean(caps.conditionalGet),
        immediateGet: Boolean(caps.immediateGet),
      };
    }

    if (typeof pkc.isConditionalMediationAvailable === "function") {
      const conditionalGet = await pkc.isConditionalMediationAvailable();
      return { supported: true, conditionalGet, immediateGet: false };
    }
  } catch {
    return { supported: true, conditionalGet: false, immediateGet: false };
  }

  return { supported: true, conditionalGet: false, immediateGet: false };
}

export function parsePasskeyRequestOptions(
  json: ServerPasskeyRequestOptionsJson,
): PublicKeyCredentialRequestOptions {
  const pkc = getPublicKeyCredentialApi();
  if (pkc && typeof pkc.parseRequestOptionsFromJSON === "function") {
    return pkc.parseRequestOptionsFromJSON(toLibDomRequestOptionsJson(json));
  }

  const parsed: PublicKeyCredentialRequestOptions = {
    challenge: decodeBase64UrlClient(json.challenge),
    rpId: json.rpId,
    ...(json.timeout !== undefined ? { timeout: json.timeout } : {}),
    ...(json.userVerification !== undefined ? { userVerification: json.userVerification } : {}),
    ...(json.allowCredentials !== undefined
      ? {
          allowCredentials: json.allowCredentials.map((item) => ({
            id: decodeBase64UrlClient(item.id),
            type: item.type,
            ...(item.transports ? { transports: [...item.transports] } : {}),
          })),
        }
      : {}),
  };
  return parsed;
}

export function serializePasskeyAssertion(
  cred: PublicKeyCredential,
): SerializedPasskeyAssertion | null {
  if (typeof cred.toJSON === "function") {
    const raw: unknown = cred.toJSON();
    if (raw && typeof raw === "object") {
      const idVal: unknown = Reflect.get(raw, "id");
      const rawIdVal: unknown = Reflect.get(raw, "rawId");
      const respVal: unknown = Reflect.get(raw, "response");
      if (
        typeof idVal === "string" &&
        typeof rawIdVal === "string" &&
        respVal &&
        typeof respVal === "object"
      ) {
        const cd: unknown = Reflect.get(respVal, "clientDataJSON");
        const ad: unknown = Reflect.get(respVal, "authenticatorData");
        const sig: unknown = Reflect.get(respVal, "signature");
        const uh: unknown = Reflect.get(respVal, "userHandle");
        if (typeof cd === "string" && typeof ad === "string" && typeof sig === "string") {
          return {
            id: idVal,
            rawId: rawIdVal,
            type: "public-key",
            response: {
              clientDataJSON: cd,
              authenticatorData: ad,
              signature: sig,
              userHandle: typeof uh === "string" ? uh : null,
            },
          };
        }
      }
    }
  }
  if (!(cred.response instanceof AuthenticatorAssertionResponse)) {
    return null;
  }

  return {
    id: cred.id,
    rawId: encodeBase64UrlClient(cred.rawId),
    type: "public-key",
    response: {
      clientDataJSON: encodeBase64UrlClient(cred.response.clientDataJSON),
      authenticatorData: encodeBase64UrlClient(cred.response.authenticatorData),
      signature: encodeBase64UrlClient(cred.response.signature),
      userHandle: cred.response.userHandle
        ? encodeBase64UrlClient(cred.response.userHandle)
        : null,
    },
  };
}

/**
 * Invoca WebAuthn Signal API únicamente ante HTTP 404 del servidor.
 * Siempre utiliza el `rpId` provisto por el servidor (jamás `window.location.hostname`)
 * y el `credentialId` codificado en Base64URL (`encoded.id`).
 */
export async function signalUnknownPasskeyIfSupported(
  serverRpId: string,
  credentialIdB64Url: string,
): Promise<void> {
  const pkc = getPublicKeyCredentialApi();
  if (!pkc || !serverRpId || !credentialIdB64Url) return;
  const signalFn: unknown = Reflect.get(pkc, "signalUnknownCredential");
  if (typeof signalFn !== "function") return;
  try {
    await (signalFn as SignalUnknownCredentialFn).call(pkc, {
      rpId: serverRpId,
      credentialId: credentialIdB64Url,
    });
  } catch {
    // Optimización progresiva: nunca romper el flujo principal si falla Signal API
  }
}

export type PasskeyFlowResult =
  | { readonly ok: true; readonly payload: AuthSessionSuccessPayload }
  | { readonly ok: false; readonly reason: "cancelled" | "unsupported" | "unknown_credential" | "error"; readonly message?: string | undefined };

async function fetchPasskeyOptions(
  apiBaseUrl: string,
  mode: "conditional" | "modal" | "immediate",
): Promise<ServerPasskeyRequestOptionsJson | null> {
  const res = await fetch(`${apiBaseUrl}/passkey/login/options`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) return null;
  const data: unknown = await res.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const challenge: unknown = Reflect.get(data, "challenge");
  const rpId: unknown = Reflect.get(data, "rpId");
  if (typeof challenge !== "string" || typeof rpId !== "string") return null;
  const timeout: unknown = Reflect.get(data, "timeout");
  const userVerification: unknown = Reflect.get(data, "userVerification");
  return {
    challenge,
    rpId,
    ...(typeof timeout === "number" ? { timeout } : {}),
    ...(userVerification === "preferred" ||
    userVerification === "required" ||
    userVerification === "discouraged"
      ? { userVerification }
      : {}),
    ...(mode !== "immediate" ? { allowCredentials: [] } : {}),
  };
}

async function verifyPasskeyOnServer(
  apiBaseUrl: string,
  serverRpId: string,
  encoded: SerializedPasskeyAssertion,
): Promise<PasskeyFlowResult> {
  const verifyRes = await fetch(`${apiBaseUrl}/passkey/login/verify`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(encoded),
  });

  if (verifyRes.status === 404) {
    await signalUnknownPasskeyIfSupported(serverRpId, encoded.id);
    return {
      ok: false,
      reason: "unknown_credential",
      message:
        "Esa Passkey ya no está vinculada a eventos.now. Inicia sesión con correo, Apple o Google.",
    };
  }

  if (!verifyRes.ok) {
    return {
      ok: false,
      reason: "error",
      message: "No fue posible verificar tu Passkey. Intenta nuevamente o usa tu correo.",
    };
  }

  const payload = (await verifyRes.json()) as AuthSessionSuccessPayload;
  return { ok: true, payload };
}

function getDomExceptionName(err: unknown): string {
  if (err && typeof err === "object") {
    const name: unknown = Reflect.get(err, "name");
    if (typeof name === "string") return name;
  }
  return "";
}

/**
 * Inicia Conditional UI (`mediation: "conditional"`) en `/login` para autocompletar Passkeys
 * al enfocar `<input autocomplete="username webauthn">`.
 */
export async function runConditionalPasskeyAutofill(input: {
  readonly apiBaseUrl: string;
  readonly signal: AbortSignal;
}): Promise<PasskeyFlowResult> {
  const caps = await getPasskeyClientCapabilities();
  if (!caps.conditionalGet) {
    return { ok: false, reason: "unsupported" };
  }

  let optionsJson: ServerPasskeyRequestOptionsJson | null;
  try {
    optionsJson = await fetchPasskeyOptions(input.apiBaseUrl, "conditional");
  } catch {
    return { ok: false, reason: "error" };
  }
  if (!optionsJson || input.signal.aborted) {
    return { ok: false, reason: "cancelled" };
  }

  const publicKey = parsePasskeyRequestOptions(optionsJson);
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({
      publicKey,
      signal: input.signal,
      mediation: "conditional",
    });
  } catch (err) {
    const name = getDomExceptionName(err);
    if (name === "NotAllowedError" || name === "AbortError") {
      return { ok: false, reason: "cancelled" };
    }
    return { ok: false, reason: "error" };
  }

  if (!(cred instanceof PublicKeyCredential)) {
    return { ok: false, reason: "cancelled" };
  }

  const encoded = serializePasskeyAssertion(cred);
  if (!encoded) {
    return { ok: false, reason: "error", message: "No se pudo leer la respuesta del autenticador." };
  }

  try {
    return await verifyPasskeyOnServer(input.apiBaseUrl, optionsJson.rpId, encoded);
  } catch {
    return {
      ok: false,
      reason: "error",
      message: "Error de conexión al verificar tu Passkey.",
    };
  }
}

/**
 * Flujo explícito del botón "Entrar con Passkey / FaceID" en `/login` (modal estándar,
 * abortando previamente cualquier petición Conditional UI activa para evitar colisiones).
 */
export async function runExplicitModalPasskeySignIn(input: {
  readonly apiBaseUrl: string;
  readonly abortConditional: () => void;
  readonly signal?: AbortSignal | undefined;
}): Promise<PasskeyFlowResult> {
  const caps = await getPasskeyClientCapabilities();
  if (!caps.supported) {
    return {
      ok: false,
      reason: "unsupported",
      message: "Tu navegador actual no soporta Passkeys. Usa Apple, Google o código por correo.",
    };
  }

  input.abortConditional();

  let optionsJson: ServerPasskeyRequestOptionsJson | null;
  try {
    optionsJson = await fetchPasskeyOptions(input.apiBaseUrl, "modal");
  } catch {
    return {
      ok: false,
      reason: "error",
      message: "No fue posible iniciar el reto de Passkey. Revisa tu conexión.",
    };
  }
  if (!optionsJson) {
    return {
      ok: false,
      reason: "error",
      message: "No fue posible obtener opciones de Passkey del servidor.",
    };
  }

  const publicKey = parsePasskeyRequestOptions(optionsJson);
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({
      publicKey,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (err) {
    const name = getDomExceptionName(err);
    if (name === "NotAllowedError" || name === "AbortError") {
      return { ok: false, reason: "cancelled" };
    }
    return {
      ok: false,
      reason: "error",
      message: "El autenticador no pudo completar el inicio de sesión.",
    };
  }

  if (!(cred instanceof PublicKeyCredential)) {
    return { ok: false, reason: "cancelled" };
  }

  const encoded = serializePasskeyAssertion(cred);
  if (!encoded) {
    return { ok: false, reason: "error", message: "Respuesta WebAuthn no compatible." };
  }

  try {
    return await verifyPasskeyOnServer(input.apiBaseUrl, optionsJson.rpId, encoded);
  } catch {
    return {
      ok: false,
      reason: "error",
      message: "Error de red al verificar tu Passkey.",
    };
  }
}

/**
 * Quick Sign-In contextual (`uiMode: "immediate"`) exclusivamente para botones de header/checkout.
 * NUNCA invocar en `/login` ni en step-up reauth.
 * - Comprueba obligatoriamente `capabilities.immediateGet` antes de llamar a `navigator.credentials.get`.
 * - Jamás pasa `signal` ni `allowCredentials` no vacío (guía `quick-sign-ins`).
 */
export async function attemptImmediateQuickSignIn(input: {
  readonly apiBaseUrl: string;
}): Promise<PasskeyFlowResult> {
  const caps = await getPasskeyClientCapabilities();
  if (!caps.immediateGet) {
    return { ok: false, reason: "unsupported" };
  }

  let optionsJson: ServerPasskeyRequestOptionsJson | null;
  try {
    optionsJson = await fetchPasskeyOptions(input.apiBaseUrl, "immediate");
  } catch {
    return { ok: false, reason: "cancelled" };
  }
  if (!optionsJson) {
    return { ok: false, reason: "cancelled" };
  }

  const publicKey = parsePasskeyRequestOptions(optionsJson);
  const immediateOpts: ImmediateCredentialRequestOptions = {
    publicKey,
    uiMode: "immediate",
  };

  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get(immediateOpts);
  } catch (err) {
    const name = getDomExceptionName(err);
    if (name === "NotAllowedError") {
      return { ok: false, reason: "cancelled" };
    }
    return { ok: false, reason: "error" };
  }

  if (!(cred instanceof PublicKeyCredential)) {
    return { ok: false, reason: "cancelled" };
  }

  const encoded = serializePasskeyAssertion(cred);
  if (!encoded) {
    return { ok: false, reason: "error" };
  }

  try {
    return await verifyPasskeyOnServer(input.apiBaseUrl, optionsJson.rpId, encoded);
  } catch {
    return { ok: false, reason: "error" };
  }
}

/**
 * Escucha progresiva de WebOTP (`OTPCredential`) ligada al ciclo de vida del paso OTP.
 * Aborta limpiamente al enviar manualmente, reenviar o desmontar.
 */
export async function listenForWebOtp(input: {
  readonly signal: AbortSignal;
  readonly onCode: (code: string) => void;
}): Promise<void> {
  if (
    typeof window === "undefined" ||
    !("OTPCredential" in window) ||
    typeof navigator === "undefined" ||
    !navigator.credentials
  ) {
    return;
  }

  const otpOpts: WebOtpCredentialRequestOptions = {
    otp: { transport: ["sms"] },
    signal: input.signal,
  };

  try {
    const cred = await navigator.credentials.get(otpOpts);
    if (!cred || input.signal.aborted) return;
    const rawCode: unknown = Reflect.get(cred, "code");
    if (typeof rawCode === "string" && /^\d{6}$/.test(rawCode.trim())) {
      input.onCode(rawCode.trim());
    }
  } catch {
    // AbortError o cancelación del usuario: ignorar limpiamente
  }
}
