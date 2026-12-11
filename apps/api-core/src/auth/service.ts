/**
 * F1-003 (🔴 Tier Rojo) — Servicio unificado de Autenticación y Autorización (`AuthService`).
 * Compatible con Better Auth sobre Cloudflare Workers (`workerd` WebCrypto + Hono).
 * Cero secretos hardcodeados: en producción exige `BETTER_AUTH_SECRET` (fail-closed);
 * en desarrollo/pruebas genera un secreto efímero CSPRNG de 256 bits por instancia.
 */

import { createProductionOtpDelivery } from "../adapters/otp-delivery";
import type { TurnstileReplayStore } from "../middleware/turnstile";
import { emitSafeAuditLog, randomBase64Url } from "./crypto";
import {
  createFailClosedOAuthAdapter,
  type OAuthProviderAdapter,
} from "./oauth";
import type { OtpDeliveryAdapter, OtpPolicyConfig } from "./otp";
import {
  DEFAULT_SESSION_TTL_SECONDS,
  authenticateSessionCookie,
  type SessionConfig,
} from "./session";
import { InMemoryAuthStore, type AuthStore } from "./store";
import { createCloudflareTurnstileVerifier, type TurnstileVerifier } from "./turnstile";
import {
  readOptionalEnvValue,
  toPublicUserDto,
  type AuthSessionRecord,
  type AuthUser,
  type MeSummaryDto,
  type MeSummaryOrganizationDto,
  type OrganizationMembership,
} from "./types";

export interface AuthServiceOptions {
  readonly store?: AuthStore | undefined;
  readonly turnstileVerifier?: TurnstileVerifier | undefined;
  readonly turnstileReplayStore?: TurnstileReplayStore | undefined;
  readonly otpDelivery?: OtpDeliveryAdapter | undefined;
  readonly oauthAdapter?: OAuthProviderAdapter | undefined;
  readonly otpPolicy?: OtpPolicyConfig | undefined;
  readonly authSecretOverride?: string | undefined;
  readonly turnstileSecretOverride?: string | undefined;
  readonly environmentOverride?: string | undefined;
  readonly allowedHostnamesOverride?: string | undefined;
  readonly cookieDomainOverride?: string | undefined;
  readonly extraAllowedOrigins?: readonly string[] | undefined;
  readonly rpIdOverride?: string | undefined;
  readonly sessionTtlSeconds?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface ResolvedRuntimeAuthConfig {
  readonly environment: string;
  readonly authSecret: string | null;
  readonly turnstileSecret: string | undefined;
  readonly allowedHostnamesRaw: string;
  readonly baseUrl: string;
  readonly storefrontOrigin: string;
  readonly cookieDomain: string | undefined;
  readonly rpId: string;
  readonly extraAllowedOrigins: readonly string[] | undefined;
  readonly sessionTtlSeconds: number;
  readonly googleClientId: string | undefined;
  readonly appleClientId: string | undefined;
}

export interface AuthService {
  readonly store: AuthStore;
  readonly turnstile: TurnstileVerifier;
  readonly otpDelivery: OtpDeliveryAdapter;
  readonly oauthAdapter: OAuthProviderAdapter;
  readonly otpPolicy: OtpPolicyConfig | undefined;
  nowMs(): number;
  resolveConfig(env?: Env): ResolvedRuntimeAuthConfig;
  resolveOtpDelivery(env?: Env): OtpDeliveryAdapter | null;
  resolveSessionConfig(env?: Env): SessionConfig | null;
  authenticateRequest(
    request: Request,
    env?: Env,
  ): Promise<
    | { readonly authenticated: true; readonly session: AuthSessionRecord; readonly user: AuthUser }
    | { readonly authenticated: false }
  >;
  getOrgMembership(userId: string, organizationId: string): OrganizationMembership | null;
  getMeSummary(request: Request, env?: Env): Promise<MeSummaryDto>;
}

function createNoopOtpDelivery(): OtpDeliveryAdapter {
  return {
    async sendEmailOtp(): Promise<void> {
      // En producción se inyecta Cloudflare Email Service (con fallback Resend).
      // Jamás imprime email ni código OTP en logs (ADR-010).
      emitSafeAuditLog({
        event: "otp.delivery.dispatched",
        outcome: "allow",
        timestamp: new Date().toISOString(),
      });
    },
  };
}

export function createAuthService(options: AuthServiceOptions = {}): AuthService {
  const store = options.store ?? new InMemoryAuthStore();
  const turnstile =
    options.turnstileVerifier ??
    createCloudflareTurnstileVerifier({
      store,
      replayStore: options.turnstileReplayStore,
    });
  const hasConfiguredOtpDelivery = options.otpDelivery !== undefined;
  const otpDelivery = options.otpDelivery ?? createNoopOtpDelivery();
  const oauthAdapter = options.oauthAdapter ?? createFailClosedOAuthAdapter();
  const nowFn = options.now ?? (() => Date.now());
  const sessionTtlSeconds = options.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;

  // Secreto efímero CSPRNG solo para entornos no productivos sin `BETTER_AUTH_SECRET` configurado
  let devEphemeralSecret: string | null = null;
  const getDevEphemeralSecret = (): string => {
    if (!devEphemeralSecret) {
      devEphemeralSecret = randomBase64Url(32);
    }
    return devEphemeralSecret;
  };

  const resolveConfig = (env?: Env): ResolvedRuntimeAuthConfig => {
    // Fail-closed: si ENVIRONMENT falta o es staging/preview/production, NO operar como dev local
    const environment =
      options.environmentOverride ?? readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    const isLocalDev = environment === "development" || environment === "test";
    const configuredSecret =
      options.authSecretOverride ?? readOptionalEnvValue(env, "BETTER_AUTH_SECRET");

    // Fail-closed fuera de development/test si falta BETTER_AUTH_SECRET
    const authSecret =
      configuredSecret ?? (isLocalDev ? getDevEphemeralSecret() : null);

    const turnstileSecret =
      options.turnstileSecretOverride ?? readOptionalEnvValue(env, "TURNSTILE_SECRET");
    const allowedHostnamesRaw =
      options.allowedHostnamesOverride ??
      readOptionalEnvValue(env, "TURNSTILE_ALLOWED_HOSTNAMES") ??
      "eventos.now,studio.eventos.now";
    const baseUrl =
      readOptionalEnvValue(env, "BETTER_AUTH_URL") ??
      (isLocalDev ? "http://127.0.0.1:8787" : "https://api.eventos.now");
    const defaultStorefrontOrigin = isLocalDev ? "http://localhost:3000" : "https://eventos.now";
    const configuredStorefront = readOptionalEnvValue(env, "STOREFRONT_URL");
    let storefrontOrigin = defaultStorefrontOrigin;
    if (configuredStorefront) {
      try {
        const parsedOrigin = new URL(configuredStorefront).origin;
        const allowedStorefrontOrigins = new Set<string>([
          "https://eventos.now",
          "https://studio.eventos.now",
          ...(environment === "staging"
            ? ["https://staging.eventos.now", "https://studio-staging.eventos.now"]
            : []),
          ...(isLocalDev ? ["http://localhost:3000", "http://127.0.0.1:3000"] : []),
          ...(options.extraAllowedOrigins ?? []),
        ]);
        if (allowedStorefrontOrigins.has(parsedOrigin)) {
          storefrontOrigin = parsedOrigin;
        }
      } catch {
        // Ignorar STOREFRONT_URL malformado y mantener origen canónico fail-closed
      }
    }
    const rpId =
      options.rpIdOverride ??
      readOptionalEnvValue(env, "WEBAUTHN_RP_ID") ??
      (isLocalDev ? "localhost" : "eventos.now");

    return {
      environment,
      authSecret,
      turnstileSecret,
      allowedHostnamesRaw,
      baseUrl,
      storefrontOrigin,
      cookieDomain: options.cookieDomainOverride,
      rpId,
      extraAllowedOrigins: options.extraAllowedOrigins,
      sessionTtlSeconds,
      googleClientId: readOptionalEnvValue(env, "GOOGLE_CLIENT_ID"),
      appleClientId: readOptionalEnvValue(env, "APPLE_CLIENT_ID"),
    };
  };

  const resolveOtpDelivery = (env?: Env): OtpDeliveryAdapter | null => {
    if (hasConfiguredOtpDelivery) return otpDelivery;
    const prodAdapter = createProductionOtpDelivery(env);
    if (prodAdapter) return prodAdapter;
    const cfg = resolveConfig(env);
    if (cfg.environment === "development" || cfg.environment === "test") {
      return otpDelivery;
    }
    // Fail-closed fuera de development/test si no hay proveedor real de correo OTP configurado
    return null;
  };

  const resolveSessionConfig = (env?: Env): SessionConfig | null => {
    const cfg = resolveConfig(env);
    if (!cfg.authSecret) return null;
    return {
      authSecret: cfg.authSecret,
      environment: cfg.environment,
      cookieDomain: cfg.cookieDomain,
      sessionTtlSeconds: cfg.sessionTtlSeconds,
      extraAllowedOrigins: cfg.extraAllowedOrigins,
    };
  };

  const authenticateRequest = async (
    request: Request,
    env?: Env,
  ): Promise<
    | { readonly authenticated: true; readonly session: AuthSessionRecord; readonly user: AuthUser }
    | { readonly authenticated: false }
  > => {
    const cfg = resolveConfig(env);
    if (!cfg.authSecret) return { authenticated: false };
    return authenticateSessionCookie({
      request,
      store,
      authSecret: cfg.authSecret,
      nowMs: nowFn(),
    });
  };

  const getOrgMembership = (
    userId: string,
    organizationId: string,
  ): OrganizationMembership | null => store.getMembership(userId, organizationId);

  const getMeSummary = async (request: Request, env?: Env): Promise<MeSummaryDto> => {
    const auth = await authenticateRequest(request, env);
    if (!auth.authenticated) {
      return {
        authenticated: false,
        activeTicketsCount: 0,
        organizations: [],
      };
    }

    const tickets = store.listTicketsByOwner(auth.user.id);
    const activeTicketsCount = tickets.filter((t) => t.status === "valid").length;
    const memberships = store.listMembershipsByUser(auth.user.id);
    const organizations: MeSummaryOrganizationDto[] = [];

    for (const membership of memberships) {
      const org = store.getOrganizationById(membership.organizationId);
      if (!org) continue;
      organizations.push({
        id: org.id,
        slug: org.slug,
        name: org.displayName,
        role: membership.role,
        trustTier: org.trustTier,
      });
    }

    return {
      authenticated: true,
      user: toPublicUserDto(auth.user),
      activeTicketsCount,
      organizations,
    };
  };

  return {
    store,
    turnstile,
    otpDelivery,
    oauthAdapter,
    otpPolicy: options.otpPolicy,
    nowMs: nowFn,
    resolveConfig,
    resolveOtpDelivery,
    resolveSessionConfig,
    authenticateRequest,
    getOrgMembership,
    getMeSummary,
  };
}
