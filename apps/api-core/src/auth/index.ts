/**
 * F1-003 (🔴 Tier Rojo) — Punto de entrada del módulo de autenticación (`apps/api-core/src/auth`).
 * Exporta únicamente la superficie pública consumida por integración, RBAC y tests (`knip` = 0).
 */

export {
  concatBytes,
  sha256Bytes,
  toArrayBufferCopy,
  utf8Encode,
} from "./crypto";

export {
  sanitizeRedirectPath,
  type OAuthProviderAdapter,
  type OAuthVerifiedProfile,
} from "./oauth";

export type { OtpDeliveryPayload } from "./otp";

export {
  createAuthRoutes,
  createMeSummaryHandler,
  createWellKnownWebAuthnHandler,
} from "./routes";

export { createAuthService } from "./service";

export {
  SESSION_COOKIE_NAME,
  issueSignedSession,
} from "./session";

export {
  InMemoryAuthStore,
  createOrgWithRole,
  seedGuestShadowBuyer,
} from "./store";

export { createCloudflareTurnstileVerifier } from "./turnstile";

export type { AuthAppEnv } from "./types";
