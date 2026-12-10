/**
 * F1-003 (🔴 Tier Rojo) — Tipos de dominio de Identidad, Sesiones, Passkeys, OAuth y RBAC.
 * Alineado con `packages/db/src/schema/identity.ts`, `organizations.ts` y `commerce.ts`.
 */

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type AuthProviderId = "google" | "apple" | "email_otp" | "whatsapp_otp";
export type AuthMethod = "passkey" | "google" | "apple" | "email_otp";
export type OAuthProvider = "google" | "apple";

/**
 * Roles canónicos de `organization_members` en PostgreSQL (`chk_org_member_role`)
 * más los alias/scopes operativos de RF-08 (`promoter`, `staff_door`, `rp`).
 */
export const DB_ORG_ROLES = [
  "owner",
  "admin",
  "finance",
  "promoter_manager",
  "gate_supervisor",
] as const;
export type DbOrgRole = (typeof DB_ORG_ROLES)[number];

export const ORG_ROLES = [
  "owner",
  "admin",
  "finance",
  "promoter_manager",
  "promoter",
  "gate_supervisor",
  "staff_door",
  "rp",
] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export type TrustTier = "tier_1" | "tier_2" | "tier_3" | "suspended";

export interface AuthUser {
  readonly id: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly phoneE164: string | null;
  readonly phoneVerified: boolean;
  readonly fullName: string;
  readonly avatarUrl: string | null;
  readonly isShadowGuest: boolean;
  readonly locale: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AuthSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly authMethod: AuthMethod;
  readonly emailVerifiedAtAuth: boolean;
  readonly stepUpAt: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface AuthAccountRecord {
  readonly id: string;
  readonly userId: string;
  readonly providerId: AuthProviderId;
  readonly accountId: string;
  readonly createdAt: string;
}

export interface PasskeyRecord {
  readonly id: string;
  readonly userId: string;
  readonly credentialId: string;
  readonly publicKeySpkiB64Url: string;
  readonly algorithm: "ES256" | "EdDSA";
  readonly counter: number;
  readonly deviceType: "singleDevice" | "multiDevice";
  readonly backedUp: boolean;
  readonly transports: readonly string[];
  readonly name: string | null;
  readonly createdAt: string;
}

export interface OrganizationRecord {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly trustTier: TrustTier;
}

export interface OrganizationMembership {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly role: OrgRole;
  readonly createdAt: string;
}

export interface ShadowOrderRecord {
  readonly id: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly buyerUserId: string;
  readonly buyerEmail: string;
  readonly status: "pending" | "paid" | "refunded" | "cancelled";
  readonly createdAt: string;
}

export interface ShadowTicketRecord {
  readonly id: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly ownerUserId: string;
  readonly serialCode: string;
  readonly status: "valid" | "checked_in" | "transferred" | "revoked" | "refunded";
}

export interface AuthAuditLogRecord {
  readonly id: string;
  readonly organizationId: string | null;
  readonly actorUserId: string | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly diffJson: Readonly<Record<string, unknown>> | null;
  readonly ipAddress: string | null;
  readonly createdAt: string;
}

export interface OtpChallengeRecord {
  readonly id: string;
  readonly email: string;
  readonly codeMacB64Url: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly expiresAtMs: number;
  readonly consumedAtMs: number | null;
  readonly createdAtMs: number;
}

export type PasskeyChallengeMode = "conditional" | "modal" | "immediate" | "reauth" | "register";

export interface PasskeyChallengeRecord {
  readonly challenge: string;
  readonly rpId: string;
  readonly mode: PasskeyChallengeMode;
  readonly expectedUserVerification: "preferred" | "required";
  readonly expectedUserId: string | null;
  readonly expiresAtMs: number;
  readonly consumedAtMs: number | null;
}

export interface OAuthTransactionRecord {
  readonly state: string;
  readonly provider: OAuthProvider;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectTo: string;
  readonly expiresAtMs: number;
  readonly consumedAtMs: number | null;
}

export interface PublicUserDto {
  readonly id: string;
  readonly fullName: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly avatarUrl: string | null;
}

export interface MeSummaryOrganizationDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: OrgRole;
  readonly trustTier: TrustTier;
}

export interface MeSummaryDto {
  readonly authenticated: boolean;
  readonly user?: PublicUserDto | undefined;
  readonly activeTicketsCount: number;
  readonly organizations: readonly MeSummaryOrganizationDto[];
}

export type AuthAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
    authSession?: AuthSessionRecord | undefined;
    authUser?: AuthUser | undefined;
    orgMembership?: OrganizationMembership | undefined;
    rlsContext?: {
      readonly currentUserId: string;
      readonly currentOrgId: string;
    } | undefined;
  };
};

export function toPublicUserDto(user: AuthUser): PublicUserDto {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    emailVerified: user.emailVerified,
    avatarUrl: user.avatarUrl,
  };
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmail(raw: string): boolean {
  const normalized = normalizeEmail(raw);
  return normalized.length >= 5 && normalized.length <= 254 && SIMPLE_EMAIL_RE.test(normalized);
}

/**
 * Lee un secreto o binding opcional de Worker `env` sin `any` ni casts inseguros.
 */
export function readOptionalEnvValue(env: Env | undefined, key: string): string | undefined {
  if (!env) return undefined;
  const val: unknown = Reflect.get(env, key);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function authErrorResponse(
  c: Context<AuthAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: c.get("requestId"),
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

/**
 * Valida que un JSON entrante sea un objeto plano y solo contenga claves en la allowlist.
 */
export function parseStrictJsonObject(
  input: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const entries = Object.entries(input);
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (!allowedKeys.has(key)) return null;
    out[key] = value;
  }
  return out;
}
