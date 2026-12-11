/**
 * F1-003 (🔴 Tier Rojo) — Servicio unificado de Autenticación y Autorización (`AuthService`).
 * Compatible con Better Auth sobre Cloudflare Workers (`workerd` WebCrypto + Hono).
 * Cero secretos hardcodeados: en producción exige `BETTER_AUTH_SECRET` (fail-closed);
 * en desarrollo/pruebas genera un secreto efímero CSPRNG de 256 bits por instancia.
 */

import { createProductionOtpDelivery } from "../adapters/otp-delivery";
import type { TurnstileReplayStore } from "../middleware/turnstile";
import { emitSafeAuditLog, randomBase64Url, sha256Base64Url } from "./crypto";
import {
  createFailClosedOAuthAdapter,
  type OAuthProviderAdapter,
} from "./oauth";
import type { OtpDeliveryAdapter, OtpPolicyConfig } from "./otp";
import {
  DEFAULT_SESSION_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  authenticateSessionCookie,
  parseCookieHeader,
  verifySessionTokenSignature,
  type SessionConfig,
} from "./session";
import { InMemoryAuthStore, type AuthStore } from "./store";
import { createCloudflareTurnstileVerifier, type TurnstileVerifier } from "./turnstile";
import {
  readOptionalEnvValue,
  toPublicUserDto,
  type AuthProviderId,
  type AuthSessionRecord,
  type AuthUser,
  type MeSummaryDto,
  type MeSummaryOrganizationDto,
  type OrgRole,
  type OrganizationMembership,
  type PasskeyRecord,
  type TrustTier,
} from "./types";

export interface AuthPgMembershipRow {
  readonly membershipId: string;
  readonly organizationId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly role: OrgRole;
  readonly trustTier: TrustTier;
}

export interface AuthPgBridge {
  isActive(env?: Env): boolean;
  upsertVerifiedUserAndAccount(input: {
    readonly env?: Env | undefined;
    readonly user: AuthUser;
    readonly providerId?: AuthProviderId | undefined;
    readonly providerAccountId?: string | undefined;
    readonly reconcileGuestEmail?: string | undefined;
  }): Promise<{
    readonly user: AuthUser;
    readonly movedOrders: number;
    readonly movedTickets: number;
  } | null>;
  persistSession(input: {
    readonly env?: Env | undefined;
    readonly session: AuthSessionRecord;
  }): Promise<boolean>;
  resolveSessionByTokenHash(input: {
    readonly env?: Env | undefined;
    readonly tokenHash: string;
    readonly nowIso: string;
  }): Promise<{
    readonly sessionId: string;
    readonly user: AuthUser;
    readonly expiresAtIso: string;
  } | null>;
  revokeSession(input: {
    readonly env?: Env | undefined;
    readonly userId: string;
    readonly sessionId: string;
  }): Promise<boolean>;
  savePasskey(input: {
    readonly env?: Env | undefined;
    readonly passkey: PasskeyRecord;
  }): Promise<boolean>;
  lookupPasskeyWithUser(input: {
    readonly env?: Env | undefined;
    readonly credentialId: string;
  }): Promise<{ readonly passkey: PasskeyRecord; readonly user: AuthUser } | null>;
  updatePasskeyCounter(input: {
    readonly env?: Env | undefined;
    readonly credentialId: string;
    readonly nextCounter: number;
  }): Promise<boolean>;
  reconcileShadowGuest(input: {
    readonly env?: Env | undefined;
    readonly email: string;
    readonly verifiedUserId: string;
  }): Promise<{ readonly movedOrders: number; readonly movedTickets: number } | null>;
  listUserMemberships(input: {
    readonly env?: Env | undefined;
    readonly userId: string;
  }): Promise<readonly AuthPgMembershipRow[] | null>;
  countActiveTicketsByUser(input: {
    readonly env?: Env | undefined;
    readonly userId: string;
  }): Promise<number | null>;
}

export interface AuthServiceOptions {
  readonly store?: AuthStore | undefined;
  readonly pgBridge?: AuthPgBridge | undefined;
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
  resolveOrgMembership(
    userId: string,
    organizationId: string,
    env?: Env,
  ): Promise<OrganizationMembership | null>;
  resolveUserMemberships(
    userId: string,
    env?: Env,
  ): Promise<readonly OrganizationMembership[]>;
  hydratePasskeyByCredentialId(credentialId: string, env?: Env): Promise<void>;
  persistPasskeyCounterToPg(
    credentialId: string,
    nextCounter: number,
    env?: Env,
  ): Promise<boolean>;
  syncVerifiedUserToPg(input: {
    readonly env?: Env | undefined;
    readonly user: AuthUser;
    readonly providerId?: AuthProviderId | undefined;
    readonly providerAccountId?: string | undefined;
    readonly reconcileGuestEmail?: string | undefined;
  }): Promise<{
    readonly user: AuthUser;
    readonly movedOrders: number;
    readonly movedTickets: number;
  }>;
  persistSessionToPg(input: {
    readonly env?: Env | undefined;
    readonly session: AuthSessionRecord;
  }): Promise<void>;
  revokeSessionAcrossIsolates(input: {
    readonly env?: Env | undefined;
    readonly userId: string;
    readonly sessionId: string;
    readonly revokedAtIso: string;
  }): Promise<void>;
  persistPasskeyToPg(input: {
    readonly env?: Env | undefined;
    readonly passkey: PasskeyRecord;
  }): Promise<void>;
  reconcileShadowGuestInPg(input: {
    readonly env?: Env | undefined;
    readonly email: string;
    readonly verifiedUserId: string;
  }): Promise<{ readonly movedOrders: number; readonly movedTickets: number } | null>;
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

  const pgBridge = options.pgBridge;

  const hydrateUserIntoStore = (user: AuthUser): AuthUser => {
    const existing = store.getUserById(user.id);
    if (existing) {
      return (
        store.updateUser(user.id, {
          email: user.email,
          emailVerified: user.emailVerified,
          phoneE164: user.phoneE164,
          fullName: user.fullName,
          isShadowGuest: user.isShadowGuest,
          locale: user.locale,
          updatedAt: user.updatedAt,
        }) ?? user
      );
    }
    return store.createUser(user);
  };

  const syncVerifiedUserToPg: AuthService["syncVerifiedUserToPg"] = async (input) => {
    if (!pgBridge || !pgBridge.isActive(input.env)) {
      return { user: input.user, movedOrders: 0, movedTickets: 0 };
    }
    const synced = await pgBridge.upsertVerifiedUserAndAccount(input);
    if (!synced) {
      return { user: input.user, movedOrders: 0, movedTickets: 0 };
    }
    // MEDIUM-2: Prevent duplicate RAM verified users when cold isolate generated a temporary ID before PG resolved canonical ID
    if (synced.user.id !== input.user.id) {
      store.evictUserAndRepointAccounts?.(input.user.id, synced.user.id);
    }
    const hydrated = hydrateUserIntoStore(synced.user);
    return {
      user: hydrated,
      movedOrders: synced.movedOrders,
      movedTickets: synced.movedTickets,
    };
  };

  const hydratePasskeyByCredentialId: AuthService["hydratePasskeyByCredentialId"] = async (
    credentialId,
    env,
  ) => {
    if (!pgBridge || !pgBridge.isActive(env)) return;
    const found = await pgBridge.lookupPasskeyWithUser({ env, credentialId });
    if (!found) {
      store.deletePasskey?.(credentialId);
      return;
    }
    hydrateUserIntoStore(found.user);
    store.savePasskey(found.passkey);
  };

  const persistPasskeyCounterToPg: AuthService["persistPasskeyCounterToPg"] = async (
    credentialId,
    nextCounter,
    env,
  ) => {
    if (!pgBridge || !pgBridge.isActive(env)) return true;
    return pgBridge.updatePasskeyCounter({ env, credentialId, nextCounter });
  };

  const persistSessionToPg: AuthService["persistSessionToPg"] = async (input) => {
    if (!pgBridge || !pgBridge.isActive(input.env)) return;
    await pgBridge.persistSession(input);
  };

  const revokeSessionAcrossIsolates: AuthService["revokeSessionAcrossIsolates"] = async (input) => {
    if (pgBridge && pgBridge.isActive(input.env)) {
      await pgBridge.revokeSession({
        env: input.env,
        userId: input.userId,
        sessionId: input.sessionId,
      });
    }
    store.revokeSession(input.sessionId, input.revokedAtIso);
  };

  const persistPasskeyToPg: AuthService["persistPasskeyToPg"] = async (input) => {
    if (!pgBridge || !pgBridge.isActive(input.env)) return;
    await pgBridge.savePasskey(input);
  };

  const reconcileShadowGuestInPg: AuthService["reconcileShadowGuestInPg"] = async (input) => {
    if (!pgBridge || !pgBridge.isActive(input.env)) return null;
    return pgBridge.reconcileShadowGuest(input);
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

    if (pgBridge && pgBridge.isActive(env)) {
      const cookies = parseCookieHeader(request.headers.get("Cookie"));
      const rawToken = cookies.get(SESSION_COOKIE_NAME);
      if (!rawToken) return { authenticated: false };
      const sig = await verifySessionTokenSignature(cfg.authSecret, rawToken);
      if (!sig.valid) return { authenticated: false };

      const tokenHash = await sha256Base64Url(rawToken);
      const nowMs = nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const resolved = await pgBridge.resolveSessionByTokenHash({ env, tokenHash, nowIso });
      if (!resolved || resolved.sessionId !== sig.sessionId) {
        const stale = store.getSessionByTokenHash(tokenHash);
        if (stale && stale.revokedAt === null) {
          store.revokeSession(stale.id, nowIso);
        }
        return { authenticated: false };
      }
      if (Date.parse(resolved.expiresAtIso) <= nowMs) {
        return { authenticated: false };
      }

      const hydratedUser = hydrateUserIntoStore(resolved.user);
      const warmSession = store.getSessionByTokenHash(tokenHash);
      const session: AuthSessionRecord =
        warmSession &&
        warmSession.id === resolved.sessionId &&
        warmSession.userId === hydratedUser.id &&
        warmSession.revokedAt === null
          ? warmSession
          : store.createSession({
              id: resolved.sessionId,
              userId: hydratedUser.id,
              tokenHash,
              authMethod: "email_otp",
              emailVerifiedAtAuth: hydratedUser.emailVerified,
              // Fail-closed on cold isolate: stepUpAt is never fabricated across isolates
              stepUpAt: null,
              ipAddress: null,
              userAgent: null,
              expiresAt: resolved.expiresAtIso,
              revokedAt: null,
              createdAt: nowIso,
            });

      return { authenticated: true, session, user: hydratedUser };
    }

    return authenticateSessionCookie({
      request,
      store,
      authSecret: cfg.authSecret,
      nowMs: nowFn(),
    });
  };

  const hydrateUserMembershipsFromPg = async (
    userId: string,
    env?: Env,
  ): Promise<readonly AuthPgMembershipRow[] | null> => {
    if (!pgBridge || !pgBridge.isActive(env)) return null;
    const rows = await pgBridge.listUserMemberships({ env, userId });
    if (!rows) return null;

    const liveOrgIds = new Set<string>();
    const nowIso = new Date(nowFn()).toISOString();
    for (const row of rows) {
      liveOrgIds.add(row.organizationId);
      store.upsertOrganization({
        id: row.organizationId,
        slug: row.slug,
        displayName: row.displayName,
        trustTier: row.trustTier,
      });
      store.upsertMembership({
        id: row.membershipId,
        organizationId: row.organizationId,
        userId,
        role: row.role,
        createdAt: nowIso,
      });
    }
    // Evict stale warm memberships that were revoked on another isolate
    for (const cached of store.listMembershipsByUser(userId)) {
      if (!liveOrgIds.has(cached.organizationId)) {
        store.removeMembership(userId, cached.organizationId);
      }
    }
    return rows;
  };

  const getOrgMembership = (
    userId: string,
    organizationId: string,
  ): OrganizationMembership | null => store.getMembership(userId, organizationId);

  const resolveOrgMembership = async (
    userId: string,
    organizationId: string,
    env?: Env,
  ): Promise<OrganizationMembership | null> => {
    if (pgBridge && pgBridge.isActive(env)) {
      await hydrateUserMembershipsFromPg(userId, env);
    }
    return store.getMembership(userId, organizationId);
  };

  const resolveUserMemberships = async (
    userId: string,
    env?: Env,
  ): Promise<readonly OrganizationMembership[]> => {
    if (pgBridge && pgBridge.isActive(env)) {
      await hydrateUserMembershipsFromPg(userId, env);
    }
    return store.listMembershipsByUser(userId);
  };

  const getMeSummary = async (request: Request, env?: Env): Promise<MeSummaryDto> => {
    const auth = await authenticateRequest(request, env);
    if (!auth.authenticated) {
      return {
        authenticated: false,
        activeTicketsCount: 0,
        organizations: [],
      };
    }

    if (pgBridge && pgBridge.isActive(env)) {
      await hydrateUserMembershipsFromPg(auth.user.id, env);
    }

    const pgTicketCount =
      pgBridge && pgBridge.isActive(env)
        ? await pgBridge.countActiveTicketsByUser({ env, userId: auth.user.id })
        : null;
    const localTickets = store.listTicketsByOwner(auth.user.id);
    const localActiveCount = localTickets.filter((t) => t.status === "valid").length;
    const activeTicketsCount = pgTicketCount !== null ? pgTicketCount : localActiveCount;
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
    resolveOrgMembership,
    resolveUserMemberships,
    hydratePasskeyByCredentialId,
    persistPasskeyCounterToPg,
    syncVerifiedUserToPg,
    persistSessionToPg,
    revokeSessionAcrossIsolates,
    persistPasskeyToPg,
    reconcileShadowGuestInPg,
    getMeSummary,
  };
}
