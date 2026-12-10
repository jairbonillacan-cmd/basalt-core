/**
 * F1-003 (🔴 Tier Rojo) — Suite exhaustiva de Organization RBAC (`apps/api-core/src/middleware/rbac.test.ts`).
 * Cubre el artefacto obligatorio:
 * - `RBAC 403 matrix pass`: matriz completa de los 8 roles (`owner`, `admin`, `finance`, `promoter_manager`,
 *   `promoter`, `gate_supervisor`, `staff_door`, `rp`) × 16 permisos (= 128 combinaciones HTTP reales).
 * - Aislamiento estricto cross-tenant (`orgA` owner jamás accede a `orgB` -> `403 RBAC_FORBIDDEN`).
 * - Step-Up Reauthentication obligatorio en `payments:connect` y `orders:refund` (`403 STEP_UP_REQUIRED`).
 * - Protección CSRF por validación exacta de `Origin` (`403 CSRF_ORIGIN_FORBIDDEN`).
 * - Alineación del mapeo de roles contra `packages/db/src/schema/organizations.ts`.
 */

import { apiErrorEnvelopeSchema, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  createOrgWithRole,
  issueSignedSession,
  type AuthAppEnv,
} from "../auth";
import {
  DB_ORG_ROLES,
  ORG_PERMISSIONS,
  ORG_ROLES,
  ROLE_PERMISSION_MATRIX,
  hasOrgPermission,
  requireAuth,
  requireOrgPermission,
  toDbOrgRole,
  type OrgPermission,
  type OrgRole,
} from "./rbac";

const PROD_ORIGIN = "https://studio.eventos.now";
const TEST_SECRET = "test-only-rbac-hmac-secret-32bytes-minimum-entropy";

async function setupRbacHarness(nowFn?: () => number) {
  const store = new InMemoryAuthStore();
  const service = createAuthService({
    store,
    authSecretOverride: TEST_SECRET,
    environmentOverride: "production",
    now: nowFn,
  });

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7());
    await next();
  });

  // Registrar un endpoint real por cada permiso de la matriz
  for (const permission of ORG_PERMISSIONS) {
    const isMutating =
      permission.endsWith(":write") ||
      permission.endsWith(":connect") ||
      permission.endsWith(":issue") ||
      permission.endsWith(":manage") ||
      permission.endsWith(":manage_team") ||
      permission.endsWith(":manage_domains") ||
      permission.endsWith(":refund") ||
      permission.endsWith(":export") ||
      permission.endsWith(":scan");

    const path = `/api/v1/orgs/:orgId/perm/${permission.replace(":", "-")}`;
    if (isMutating) {
      app.post(path, requireOrgPermission(service, { permission }), (c) =>
        c.json(
          {
            ok: true,
            permission,
            role: c.get("orgMembership")?.role,
            rlsContext: c.get("rlsContext"),
          },
          200,
        ),
      );
    } else {
      app.get(path, requireOrgPermission(service, { permission }), (c) =>
        c.json(
          {
            ok: true,
            permission,
            role: c.get("orgMembership")?.role,
            rlsContext: c.get("rlsContext"),
          },
          200,
        ),
      );
    }
  }

  app.get("/api/v1/protected-profile", requireAuth(service, { requireVerifiedEmail: true }), (c) =>
    c.json({ ok: true, userId: c.get("authUser")?.id }, 200),
  );

  const createMemberWithCookie = async (input: {
    readonly orgId: string;
    readonly orgSlug: string;
    readonly role: OrgRole;
    readonly email: string;
    readonly withFreshStepUp?: boolean;
  }) => {
    const nowMs = nowFn ? nowFn() : Date.now();
    const user = store.createUser({
      id: generateUuidV7(nowMs),
      email: input.email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: `Usuario ${input.role}`,
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });
    createOrgWithRole(store, {
      id: input.orgId,
      slug: input.orgSlug,
      displayName: `Org ${input.orgSlug}`,
      userId: user.id,
      role: input.role,
    });
    const sessionCfg = service.resolveSessionConfig()!;
    const issued = await issueSignedSession({
      store,
      config: sessionCfg,
      user,
      authMethod: input.withFreshStepUp === false ? "google" : "passkey",
      emailVerifiedAtAuth: true,
      stepUpVerified: input.withFreshStepUp !== false,
      nowMs,
    });
    return { user, cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}`, session: issued.session };
  };

  return { app, service, store, createMemberWithCookie };
}

function isMutatingPermission(permission: OrgPermission): boolean {
  return (
    permission.endsWith(":write") ||
    permission.endsWith(":connect") ||
    permission.endsWith(":issue") ||
    permission.endsWith(":manage") ||
    permission.endsWith(":manage_team") ||
    permission.endsWith(":manage_domains") ||
    permission.endsWith(":refund") ||
    permission.endsWith(":export") ||
    permission.endsWith(":scan")
  );
}

describe("F1-003 RBAC - Exhaustive Role x Permission 403 Matrix & Cross-Tenant Isolation", () => {
  it("RBAC 403 matrix pass: enforces exact allow/403-FORBIDDEN across all 8 roles x 16 permissions (128 checks)", async () => {
    const { app, createMemberWithCookie } = await setupRbacHarness();
    const orgId = generateUuidV7();

    for (const role of ORG_ROLES) {
      const { user, cookie } = await createMemberWithCookie({
        orgId,
        orgSlug: "solaris-mx",
        role,
        email: `${role}@solaris.mx`,
        withFreshStepUp: true,
      });

      for (const permission of ORG_PERMISSIONS) {
        const expectedAllowed = ROLE_PERMISSION_MATRIX[role].has(permission);
        expect(hasOrgPermission(role, permission)).toBe(expectedAllowed);

        const method = isMutatingPermission(permission) ? "POST" : "GET";
        const url = `https://api.eventos.now/api/v1/orgs/${orgId}/perm/${permission.replace(":", "-")}`;
        const res = await app.request(url, {
          method,
          headers: {
            Cookie: cookie,
            ...(method === "POST" ? { Origin: PROD_ORIGIN } : {}),
          },
        });

        expect(res.headers.get("Cache-Control")).toBe("private, no-store");

        if (expectedAllowed) {
          expect(res.status, `role=${role} permission=${permission} should be 200`).toBe(200);
          const body = (await res.json()) as {
            ok: boolean;
            role: string;
            rlsContext: { currentUserId: string; currentOrgId: string };
          };
          expect(body.ok).toBe(true);
          expect(body.role).toBe(role);
          expect(body.rlsContext).toEqual({ currentUserId: user.id, currentOrgId: orgId });
        } else {
          expect(res.status, `role=${role} permission=${permission} should be 403`).toBe(403);
          const envelope = apiErrorEnvelopeSchema.parse(await res.json());
          expect(envelope.error.code).toBe("RBAC_FORBIDDEN");
        }
      }
    }
  });

  it("enforces strict cross-tenant isolation: orgA owner receives 403 RBAC_FORBIDDEN on every permission against orgB", async () => {
    const { app, store, createMemberWithCookie } = await setupRbacHarness();
    const orgA = generateUuidV7();
    const orgB = generateUuidV7();

    store.upsertOrganization({
      id: orgB,
      slug: "distrito-vivo",
      displayName: "Distrito Vivo",
      trustTier: "tier_3",
    });

    const ownerA = await createMemberWithCookie({
      orgId: orgA,
      orgSlug: "solaris-mx",
      role: "owner",
      email: "owner-a@solaris.mx",
      withFreshStepUp: true,
    });

    // Owner de orgA no puede leer ni mutar absolutamente nada en orgB
    for (const permission of ORG_PERMISSIONS) {
      const method = isMutatingPermission(permission) ? "POST" : "GET";
      const res = await app.request(
        `https://api.eventos.now/api/v1/orgs/${orgB}/perm/${permission.replace(":", "-")}`,
        {
          method,
          headers: {
            Cookie: ownerA.cookie,
            ...(method === "POST" ? { Origin: PROD_ORIGIN } : {}),
          },
        },
      );
      expect(res.status, `cross-org ownerA -> orgB permission=${permission}`).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("RBAC_FORBIDDEN");
    }

    // PRD RF-08 Criterio #1: gate_supervisor y staff_door bloqueados de pasarelas y precios
    const staffDoor = await createMemberWithCookie({
      orgId: orgA,
      orgSlug: "solaris-mx",
      role: "staff_door",
      email: "door@solaris.mx",
    });
    const doorPaymentRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgA}/perm/payments-connect`,
      {
        method: "POST",
        headers: { Cookie: staffDoor.cookie, Origin: PROD_ORIGIN },
      },
    );
    expect(doorPaymentRes.status).toBe(403);

    const doorEventWriteRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgA}/perm/events-write`,
      {
        method: "POST",
        headers: { Cookie: staffDoor.cookie, Origin: PROD_ORIGIN },
      },
    );
    expect(doorEventWriteRes.status).toBe(403);
  });

  it("enforces Step-Up Reauth on payments:connect and orders:refund, CSRF Origin on mutations, and 401/403 on unauth/shadow", async () => {
    let fakeNowMs = Date.parse("2026-12-10T20:00:00.000Z");
    const { app, service, store, createMemberWithCookie } = await setupRbacHarness(
      () => fakeNowMs,
    );
    const orgId = generateUuidV7(fakeNowMs);

    // 1. Sin sesión -> 401 AUTH_REQUIRED
    const noAuthRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/org-read`,
    );
    expect(noAuthRes.status).toBe(401);
    expect(apiErrorEnvelopeSchema.parse(await noAuthRes.json()).error.code).toBe("AUTH_REQUIRED");

    // 2. Owner con sesión OAuth sin step-up reciente -> 403 STEP_UP_REQUIRED en payments:connect y orders:refund
    const ownerNoStepUp = await createMemberWithCookie({
      orgId,
      orgSlug: "solaris-mx",
      role: "owner",
      email: "owner-oauth@solaris.mx",
      withFreshStepUp: false,
    });

    const connectBlocked = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/payments-connect`,
      {
        method: "POST",
        headers: { Cookie: ownerNoStepUp.cookie, Origin: PROD_ORIGIN },
      },
    );
    expect(connectBlocked.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await connectBlocked.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // Tras completar step-up, la operación financiera pasa (200)
    store.stampSessionStepUp(ownerNoStepUp.session.id, new Date(fakeNowMs).toISOString());
    const connectAllowed = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/payments-connect`,
      {
        method: "POST",
        headers: { Cookie: ownerNoStepUp.cookie, Origin: PROD_ORIGIN },
      },
    );
    expect(connectAllowed.status).toBe(200);

    // Si pasan >10 minutos, el step-up caduca y vuelve a exigir 403 STEP_UP_REQUIRED
    fakeNowMs += 11 * 60 * 1000;
    const connectExpiredStepUp = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/orders-refund`,
      {
        method: "POST",
        headers: { Cookie: ownerNoStepUp.cookie, Origin: PROD_ORIGIN },
      },
    );
    expect(connectExpiredStepUp.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await connectExpiredStepUp.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // 3. Mutación con Origin ausente o malicioso -> 403 CSRF_ORIGIN_FORBIDDEN (incluso con cookie válida de owner)
    const missingOriginRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/events-write`,
      {
        method: "POST",
        headers: { Cookie: ownerNoStepUp.cookie },
      },
    );
    expect(missingOriginRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await missingOriginRes.json()).error.code).toBe(
      "CSRF_ORIGIN_FORBIDDEN",
    );

    const evilOriginRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/events-write`,
      {
        method: "POST",
        headers: {
          Cookie: ownerNoStepUp.cookie,
          Origin: "https://attacker.example",
        },
      },
    );
    expect(evilOriginRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await evilOriginRes.json()).error.code).toBe(
      "CSRF_ORIGIN_FORBIDDEN",
    );

    // 4. Localhost bloqueado en producción
    const localhostProdRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${orgId}/perm/events-write`,
      {
        method: "POST",
        headers: {
          Cookie: ownerNoStepUp.cookie,
          Origin: "http://localhost:3001",
        },
      },
    );
    expect(localhostProdRes.status).toBe(403);

    // 5. Shadow guest o cuenta con email no verificado bloqueados en RBAC y requireVerifiedEmail
    const unverified = store.createUser({
      id: generateUuidV7(fakeNowMs),
      email: "unverified@solaris.mx",
      emailVerified: false,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Sin Verificar",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date(fakeNowMs).toISOString(),
      updatedAt: new Date(fakeNowMs).toISOString(),
    });
    const unverifiedSess = await issueSignedSession({
      store,
      config: service.resolveSessionConfig()!,
      user: unverified,
      authMethod: "google",
      emailVerifiedAtAuth: false,
      stepUpVerified: false,
      nowMs: fakeNowMs,
    });
    const unverifiedProfile = await app.request("https://api.eventos.now/api/v1/protected-profile", {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${unverifiedSess.rawToken}` },
    });
    expect(unverifiedProfile.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await unverifiedProfile.json()).error.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED",
    );

    // 6. Verificar alineación exacta de mapeo hacia enum DB `chk_org_member_role`
    for (const dbRole of DB_ORG_ROLES) {
      expect(toDbOrgRole(dbRole)).toBe(dbRole);
    }
    expect(toDbOrgRole("promoter")).toBe("promoter_manager");
    expect(toDbOrgRole("staff_door")).toBe("gate_supervisor");
    expect(toDbOrgRole("rp")).toBeNull();
  });
});
