/**
 * F1-003 (🔴 Tier Rojo) — Middleware Organization RBAC + Aislamiento Cross-Tenant + Protección CSRF.
 * Alineado con `packages/db/src/schema/organizations.ts`, `migrations/0001_rls_and_roles.sql`,
 * `docs/adr/ADR-006-auth-identity-and-multitenant-rbac.md` y `docs/architecture/api-contracts.md §2.5`.
 *
 * Garantías innegociables:
 * - Matriz estricta de permisos por rol (`owner`, `admin`, `finance`, `promoter_manager`,
 *   `promoter`, `gate_supervisor`, `staff_door`, `rp`) — cero escalación implícita.
 * - Validación server-side exclusiva contra `organization_members` (jamás confía en headers o claims del cliente).
 * - Aislamiento estricto cross-tenant: ser `owner` en `orgA` devuelve `403 RBAC_FORBIDDEN` en `orgB`.
 * - Protección CSRF por validación exacta de `Origin` en toda mutación (POST/PUT/PATCH/DELETE).
 * - Step-up obligatorio (Passkey/OTP reciente) para operaciones financieras sensibles (`payments:connect`, `orders:refund`).
 * - Inyecta `rlsContext = { currentUserId, currentOrgId }` para `withRlsContext` en PostgreSQL RLS.
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import type { Context, MiddlewareHandler } from "hono";
import { emitSafeAuditLog } from "../auth/crypto";
import type { AuthService } from "../auth/service";
import { validateCsrfOrigin } from "../auth/session";
import {
  DB_ORG_ROLES,
  ORG_ROLES,
  authErrorResponse,
  type AuthAppEnv,
  type DbOrgRole,
  type OrgRole,
} from "../auth/types";

export { DB_ORG_ROLES, ORG_ROLES, type DbOrgRole, type OrgRole };

export const ORG_PERMISSIONS = [
  "org:read",
  "org:manage_team",
  "org:manage_domains",
  "payments:read",
  "payments:connect",
  "events:read",
  "events:write",
  "courtesies:issue",
  "rps:manage",
  "rps:read_own",
  "orders:read",
  "orders:refund",
  "reports:export",
  "staff_codes:manage",
  "checkin:scan",
  "audit_logs:read",
] as const;

export type OrgPermission = (typeof ORG_PERMISSIONS)[number];

/**
 * Permisos financieros sensibles que exigen Step-Up reciente (Passkey o OTP <= 10 min, ADR-006 §3.2).
 */
const STEP_UP_REQUIRED_PERMISSIONS: ReadonlySet<OrgPermission> = new Set<OrgPermission>([
  "payments:connect",
  "orders:refund",
]);

const DEFAULT_STEP_UP_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutos

/**
 * Mapeo explícito de roles operativos hacia el enum estricto `chk_org_member_role` de PostgreSQL.
 * `staff_door` y `rp` retornan `null` porque operan con scopes dedicados (`staff_access_codes` / `rp_links`),
 * nunca escalando a `gate_supervisor` o miembro admin en RLS.
 */
export function toDbOrgRole(role: OrgRole): DbOrgRole | null {
  switch (role) {
    case "owner":
      return "owner";
    case "admin":
      return "admin";
    case "finance":
      return "finance";
    case "promoter_manager":
    case "promoter":
      return "promoter_manager";
    case "gate_supervisor":
      return "gate_supervisor";
    case "staff_door":
    case "rp":
      return null;
  }
}

/**
 * Matriz canónica de mínimo privilegio (Role × Permission).
 * Cualquier combinación ausente se deniega por defecto (`fail-closed`).
 */
export const ROLE_PERMISSION_MATRIX: Readonly<Record<OrgRole, ReadonlySet<OrgPermission>>> = {
  owner: new Set<OrgPermission>([
    "org:read",
    "org:manage_team",
    "org:manage_domains",
    "payments:read",
    "payments:connect",
    "events:read",
    "events:write",
    "courtesies:issue",
    "rps:manage",
    "rps:read_own",
    "orders:read",
    "orders:refund",
    "reports:export",
    "staff_codes:manage",
    "checkin:scan",
    "audit_logs:read",
  ]),
  admin: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "events:write",
    "courtesies:issue",
    "rps:manage",
    "rps:read_own",
    "orders:read",
    "reports:export",
    "staff_codes:manage",
    "checkin:scan",
    "audit_logs:read",
  ]),
  finance: new Set<OrgPermission>([
    "org:read",
    "payments:read",
    "events:read",
    "orders:read",
    "orders:refund",
    "reports:export",
    "audit_logs:read",
  ]),
  promoter_manager: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "courtesies:issue",
    "rps:manage",
    "rps:read_own",
  ]),
  promoter: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "courtesies:issue",
    "rps:manage",
    "rps:read_own",
  ]),
  gate_supervisor: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "staff_codes:manage",
    "checkin:scan",
  ]),
  staff_door: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "checkin:scan",
  ]),
  rp: new Set<OrgPermission>([
    "org:read",
    "events:read",
    "rps:read_own",
  ]),
};

export function hasOrgPermission(role: OrgRole, permission: OrgPermission): boolean {
  return ROLE_PERMISSION_MATRIX[role].has(permission);
}

export function isStepUpFresh(
  stepUpAtIso: string | null,
  nowMs: number,
  maxAgeMs: number = DEFAULT_STEP_UP_MAX_AGE_MS,
): boolean {
  if (!stepUpAtIso) return false;
  const parsed = Date.parse(stepUpAtIso);
  if (Number.isNaN(parsed)) return false;
  return nowMs - parsed <= maxAgeMs && parsed <= nowMs + 60_000;
}

function ensureMiddlewareRequestId(c: Context<AuthAppEnv>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

export interface RequireAuthOptions {
  readonly requireVerifiedEmail?: boolean | undefined;
}

/**
 * Middleware que exige sesión firmada válida, protege mutaciones contra CSRF por `Origin`
 * y garantiza `Cache-Control: private, no-store`.
 */
export function requireAuth(
  service: AuthService,
  options: RequireAuthOptions = {},
): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    const requestId = ensureMiddlewareRequestId(c);
    c.header("Cache-Control", "private, no-store");

    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      emitSafeAuditLog({
        event: "rbac.csrf_denied",
        outcome: "deny",
        code: "CSRF_ORIGIN_FORBIDDEN",
        requestId,
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para esta operación.",
        false,
      );
    }

    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return authErrorResponse(
        c,
        401,
        "AUTH_REQUIRED",
        "Se requiere una sesión autenticada válida.",
        false,
      );
    }

    if (options.requireVerifiedEmail && (!auth.user.emailVerified || auth.user.isShadowGuest)) {
      return authErrorResponse(
        c,
        403,
        "EMAIL_VERIFICATION_REQUIRED",
        "Debes verificar tu correo electrónico antes de continuar.",
        false,
      );
    }

    c.set("authSession", auth.session);
    c.set("authUser", auth.user);
    await next();
  };
}

export interface RequireOrgPermissionOptions {
  readonly permission: OrgPermission;
  readonly orgIdParam?: string | undefined;
  readonly requireStepUp?: boolean | undefined;
  readonly stepUpMaxAgeMs?: number | undefined;
}

/**
 * Middleware RBAC multi-organización estricto con aislamiento cross-tenant.
 * - Valida CSRF `Origin` en mutaciones.
 * - Valida sesión autenticada (`401 AUTH_REQUIRED`).
 * - Consulta `organization_members` para `(authUser.id, orgId)` — si no es miembro o carece del permiso -> `403 RBAC_FORBIDDEN`.
 * - En permisos sensibles (`payments:connect`, `orders:refund`) o `requireStepUp: true` -> exige step-up reciente (`403 STEP_UP_REQUIRED`).
 * - Fija `orgMembership` y `rlsContext` para pasar a `withRlsContext` en PostgreSQL.
 */
export function requireOrgPermission(
  service: AuthService,
  options: RequireOrgPermissionOptions,
): MiddlewareHandler<AuthAppEnv> {
  const paramName = options.orgIdParam ?? "orgId";
  const enforceStepUp =
    options.requireStepUp ?? STEP_UP_REQUIRED_PERMISSIONS.has(options.permission);
  const stepUpMaxAgeMs = options.stepUpMaxAgeMs ?? DEFAULT_STEP_UP_MAX_AGE_MS;

  return async (c, next) => {
    const requestId = ensureMiddlewareRequestId(c);
    c.header("Cache-Control", "private, no-store");

    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      emitSafeAuditLog({
        event: "rbac.csrf_denied",
        outcome: "deny",
        code: "CSRF_ORIGIN_FORBIDDEN",
        requestId,
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para esta operación de organización.",
        false,
      );
    }

    let session = c.get("authSession");
    let user = c.get("authUser");

    if (!session || !user) {
      const auth = await service.authenticateRequest(c.req.raw, c.env);
      if (!auth.authenticated) {
        return authErrorResponse(
          c,
          401,
          "AUTH_REQUIRED",
          "Se requiere iniciar sesión para acceder a Promoter Studio.",
          false,
        );
      }
      session = auth.session;
      user = auth.user;
      c.set("authSession", session);
      c.set("authUser", user);
    }

    if (user.isShadowGuest || !user.emailVerified) {
      return authErrorResponse(
        c,
        403,
        "RBAC_FORBIDDEN",
        "Las cuentas de invitado o sin correo verificado no pueden acceder a organizaciones.",
        false,
      );
    }

    const orgId = c.req.param(paramName);
    if (!orgId || !isValidUuid(orgId)) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Identificador de organización inválido.",
        false,
      );
    }

    const membership = await service.resolveOrgMembership(user.id, orgId, c.env);
    if (!membership || !hasOrgPermission(membership.role, options.permission)) {
      emitSafeAuditLog({
        event: "rbac.permission_denied",
        outcome: "deny",
        code: "RBAC_FORBIDDEN",
        userId: user.id,
        organizationId: orgId,
        requestId,
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "RBAC_FORBIDDEN",
        "No tienes permisos suficientes en esta organización para realizar esta acción.",
        false,
        {
          required_permission: options.permission,
        },
      );
    }

    if (enforceStepUp && !isStepUpFresh(session.stepUpAt, service.nowMs(), stepUpMaxAgeMs)) {
      emitSafeAuditLog({
        event: "rbac.step_up_required",
        outcome: "deny",
        code: "STEP_UP_REQUIRED",
        userId: user.id,
        organizationId: orgId,
        requestId,
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "STEP_UP_REQUIRED",
        "Esta operación sensible requiere reautenticación reciente con Passkey o código OTP.",
        true,
        {
          required_permission: options.permission,
        },
      );
    }

    c.set("orgMembership", membership);
    c.set("rlsContext", {
      currentUserId: user.id,
      currentOrgId: orgId,
    });

    await next();
  };
}
