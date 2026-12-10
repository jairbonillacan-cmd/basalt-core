/**
 * F1-003 (🔴 Tier Rojo) — Guest Shadow Reconciliation segura (ADR-006 / RF-08).
 *
 * Regla de oro anti-Account Takeover:
 * - Solo se permite promover o fusionar órdenes/boletos de un `guest` shadow user
 *   cuando existe verificación criptográfica del email (`emailVerified === true`).
 * - Cualquier intento de merge desde un email no verificado, sesión no verificada,
 *   correo distinto al del titular o hacia un usuario no-shadow se RECHAZA categóricamente
 *   con HTTP 403 (`UNVERIFIED_EMAIL_MERGE_FORBIDDEN`) sin mutar una sola fila.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import { emitSafeAuditLog } from "./crypto";
import type { AuthStore } from "./store";
import {
  isValidEmail,
  normalizeEmail,
  type AuthProviderId,
  type AuthUser,
} from "./types";

export type GuestReconciliationResult =
  | {
      readonly ok: true;
      readonly user: AuthUser;
      readonly reconciledOrdersCount: number;
      readonly reconciledTicketsCount: number;
      readonly promotedFromShadow: boolean;
      readonly mergedShadowUserIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: 403;
      readonly code: "UNVERIFIED_EMAIL_MERGE_FORBIDDEN";
      readonly message: string;
      readonly reason: string;
    };

export interface VerifiedIdentityMergeInput {
  readonly store: AuthStore;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly providerId: AuthProviderId;
  readonly providerAccountId: string;
  readonly fullName?: string | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly ipAddress?: string | null | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Ejecuta alta/login con reconciliación automática de compras Guest.
 * Si `emailVerified !== true` y existe un shadow guest o cuenta previa con ese correo,
 * rechaza categóricamente con `403 UNVERIFIED_EMAIL_MERGE_FORBIDDEN`.
 */
export function authenticateAndReconcileEmailIdentity(
  input: VerifiedIdentityMergeInput,
): GuestReconciliationResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!isValidEmail(input.email)) {
    return rejectUnverifiedMerge(input.store, {
      actorUserId: null,
      reason: "invalid_email",
      ipAddress: input.ipAddress ?? null,
      requestId: input.requestId,
      nowIso,
    });
  }

  const normalizedEmail = normalizeEmail(input.email);
  const matchingUsers = input.store.listUsersByEmail(normalizedEmail);
  const existingLinkedAccount = input.store.getAccountByProvider(
    input.providerId,
    input.providerAccountId,
  );

  // REGLA CRÍTICA ANTI-ATO: jamás fusionar ni promover con email no verificado
  if (input.emailVerified !== true) {
    return rejectUnverifiedMerge(input.store, {
      actorUserId: existingLinkedAccount?.userId ?? null,
      reason: "email_not_verified",
      ipAddress: input.ipAddress ?? null,
      requestId: input.requestId,
      nowIso,
    });
  }

  // 1. Determinar el usuario verificado destino
  let targetUser: AuthUser | null = existingLinkedAccount
    ? input.store.getUserById(existingLinkedAccount.userId)
    : null;

  const nonShadowMatch = matchingUsers.find((u) => !u.isShadowGuest) ?? null;
  const shadowMatches = matchingUsers.filter((u) => u.isShadowGuest);

  let promotedFromShadow = false;
  let reconciledOrdersCount = 0;
  let reconciledTicketsCount = 0;
  const mergedShadowUserIds: string[] = [];

  if (!targetUser) {
    if (nonShadowMatch) {
      // Pre-Auth ATO defense: revocar sesiones previas si la cuenta existía sin verificar
      if (!nonShadowMatch.emailVerified) {
        const revoked = input.store.revokeAllUserSessions(nonShadowMatch.id, nowIso);
        if (revoked > 0) {
          input.store.appendAuditLog({
            id: generateUuidV7(nowMs),
            organizationId: null,
            actorUserId: nonShadowMatch.id,
            action: "auth.pre_verification_sessions_revoked",
            entityType: "user",
            entityId: nonShadowMatch.id,
            diffJson: { revokedCount: revoked, provider: input.providerId },
            ipAddress: input.ipAddress ?? null,
            createdAt: nowIso,
          });
        }
      }
      targetUser = input.store.updateUser(nonShadowMatch.id, {
        emailVerified: true,
        ...(input.avatarUrl !== undefined && !nonShadowMatch.avatarUrl
          ? { avatarUrl: input.avatarUrl }
          : {}),
        updatedAt: nowIso,
      });
    } else if (shadowMatches.length > 0) {
      // Promoción directa del shadow guest principal a cuenta verificada
      const primaryShadow = shadowMatches[0]!;
      const existingOrders = input.store.listOrdersByBuyer(primaryShadow.id);
      const existingTickets = input.store.listTicketsByOwner(primaryShadow.id);
      reconciledOrdersCount += existingOrders.length;
      reconciledTicketsCount += existingTickets.length;
      promotedFromShadow = true;
      mergedShadowUserIds.push(primaryShadow.id);

      targetUser = input.store.updateUser(primaryShadow.id, {
        emailVerified: true,
        isShadowGuest: false,
        ...(input.fullName && primaryShadow.fullName === "Asistente Invitado"
          ? { fullName: input.fullName.trim().slice(0, 120) }
          : {}),
        ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
        updatedAt: nowIso,
      });
    } else {
      const derivedName =
        input.fullName?.trim().slice(0, 120) ||
        normalizedEmail.split("@")[0]?.slice(0, 120) ||
        "Asistente";
      targetUser = input.store.createUser({
        id: generateUuidV7(nowMs),
        email: normalizedEmail,
        emailVerified: true,
        phoneE164: null,
        phoneVerified: false,
        fullName: derivedName,
        avatarUrl: input.avatarUrl ?? null,
        isShadowGuest: false,
        locale: "es-MX",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
  } else if (!targetUser.emailVerified || targetUser.isShadowGuest) {
    // Promoción del usuario ya vinculado al proveedor + revocación de sesiones previas no verificadas
    if (!targetUser.emailVerified) {
      input.store.revokeAllUserSessions(targetUser.id, nowIso);
    }
    if (targetUser.isShadowGuest) {
      reconciledOrdersCount += input.store.listOrdersByBuyer(targetUser.id).length;
      reconciledTicketsCount += input.store.listTicketsByOwner(targetUser.id).length;
      promotedFromShadow = true;
      mergedShadowUserIds.push(targetUser.id);
    }
    targetUser = input.store.updateUser(targetUser.id, {
      email: normalizedEmail,
      emailVerified: true,
      isShadowGuest: false,
      updatedAt: nowIso,
    });
  }

  if (!targetUser) {
    return rejectUnverifiedMerge(input.store, {
      actorUserId: null,
      reason: "target_user_resolution_failed",
      ipAddress: input.ipAddress ?? null,
      requestId: input.requestId,
      nowIso,
    });
  }

  // 2. Fusionar cualquier otro shadow guest restante con el mismo email verificado
  for (const shadow of shadowMatches) {
    if (shadow.id === targetUser.id) continue;
    // Nunca absorber un usuario ya verificado o no-shadow
    if (!shadow.isShadowGuest || shadow.emailVerified) continue;

    const moved = input.store.reassignGuestAssetsAtomically(shadow.id, targetUser.id);
    reconciledOrdersCount += moved.movedOrders;
    reconciledTicketsCount += moved.movedTickets;
    input.store.deleteShadowUser(shadow.id);
    mergedShadowUserIds.push(shadow.id);
  }

  // 3. Vincular cuenta de proveedor
  input.store.upsertAccount({
    id: existingLinkedAccount?.id ?? generateUuidV7(nowMs),
    userId: targetUser.id,
    providerId: input.providerId,
    accountId: input.providerAccountId,
    createdAt: existingLinkedAccount?.createdAt ?? nowIso,
  });

  if (mergedShadowUserIds.length > 0) {
    input.store.appendAuditLog({
      id: generateUuidV7(nowMs),
      organizationId: null,
      actorUserId: targetUser.id,
      action: "guest_shadow.reconciled",
      entityType: "user",
      entityId: targetUser.id,
      diffJson: {
        provider: input.providerId,
        promotedFromShadow,
        mergedShadowCount: mergedShadowUserIds.length,
        reconciledOrdersCount,
        reconciledTicketsCount,
      },
      ipAddress: input.ipAddress ?? null,
      createdAt: nowIso,
    });

    emitSafeAuditLog({
      event: "guest_shadow.reconciled",
      outcome: "allow",
      userId: targetUser.id,
      provider: input.providerId,
      requestId: input.requestId,
      timestamp: nowIso,
    });
  }

  return {
    ok: true,
    user: targetUser,
    reconciledOrdersCount,
    reconciledTicketsCount,
    promotedFromShadow,
    mergedShadowUserIds,
  };
}

export interface ExplicitGuestReconcileInput {
  readonly store: AuthStore;
  readonly targetUser: AuthUser;
  readonly sessionEmailVerifiedAtAuth: boolean;
  readonly guestEmail: string;
  readonly proofEmailVerified: boolean;
  readonly ipAddress?: string | null | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Reconciliación explícita de shadow guest desde una sesión activa (ej. `POST /api/v1/auth/reconcile-guest`).
 * Rechaza con `403 UNVERIFIED_EMAIL_MERGE_FORBIDDEN` ante cualquier falta de verificación o discrepancia de email.
 */
export function reconcileGuestShadowForSession(
  input: ExplicitGuestReconcileInput,
): GuestReconciliationResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (
    !input.proofEmailVerified ||
    !input.sessionEmailVerifiedAtAuth ||
    !input.targetUser.emailVerified ||
    input.targetUser.isShadowGuest ||
    !input.targetUser.email ||
    !isValidEmail(input.guestEmail)
  ) {
    return rejectUnverifiedMerge(input.store, {
      actorUserId: input.targetUser.id,
      reason: "unverified_session_or_email",
      ipAddress: input.ipAddress ?? null,
      requestId: input.requestId,
      nowIso,
    });
  }

  const targetEmail = normalizeEmail(input.targetUser.email);
  const requestedEmail = normalizeEmail(input.guestEmail);
  if (targetEmail !== requestedEmail) {
    return rejectUnverifiedMerge(input.store, {
      actorUserId: input.targetUser.id,
      reason: "email_mismatch_forbidden",
      ipAddress: input.ipAddress ?? null,
      requestId: input.requestId,
      nowIso,
    });
  }

  const candidates = input.store.listUsersByEmail(requestedEmail);
  const shadowCandidates: AuthUser[] = [];

  // Fase 1 (solo lectura): validar todos los candidatos ANTES de mutar una sola fila
  for (const candidate of candidates) {
    if (candidate.id === input.targetUser.id) continue;
    if (!candidate.isShadowGuest || candidate.emailVerified) {
      return rejectUnverifiedMerge(input.store, {
        actorUserId: input.targetUser.id,
        reason: "cannot_merge_verified_account",
        ipAddress: input.ipAddress ?? null,
        requestId: input.requestId,
        nowIso,
      });
    }
    shadowCandidates.push(candidate);
  }

  let reconciledOrdersCount = 0;
  let reconciledTicketsCount = 0;
  const mergedShadowUserIds: string[] = [];

  // Fase 2 (mutación): todos los candidatos verificados como shadow guest no verificado
  for (const candidate of shadowCandidates) {
    const moved = input.store.reassignGuestAssetsAtomically(candidate.id, input.targetUser.id);
    reconciledOrdersCount += moved.movedOrders;
    reconciledTicketsCount += moved.movedTickets;
    input.store.deleteShadowUser(candidate.id);
    mergedShadowUserIds.push(candidate.id);
  }

  if (mergedShadowUserIds.length > 0) {
    input.store.appendAuditLog({
      id: generateUuidV7(nowMs),
      organizationId: null,
      actorUserId: input.targetUser.id,
      action: "guest_shadow.reconciled",
      entityType: "user",
      entityId: input.targetUser.id,
      diffJson: {
        mergedShadowCount: mergedShadowUserIds.length,
        reconciledOrdersCount,
        reconciledTicketsCount,
      },
      ipAddress: input.ipAddress ?? null,
      createdAt: nowIso,
    });
  }

  return {
    ok: true,
    user: input.targetUser,
    reconciledOrdersCount,
    reconciledTicketsCount,
    promotedFromShadow: false,
    mergedShadowUserIds,
  };
}

function rejectUnverifiedMerge(
  store: AuthStore,
  input: {
    readonly actorUserId: string | null;
    readonly reason: string;
    readonly ipAddress: string | null;
    readonly requestId?: string | undefined;
    readonly nowIso: string;
  },
): Extract<GuestReconciliationResult, { readonly ok: false }> {
  store.appendAuditLog({
    id: generateUuidV7(),
    organizationId: null,
    actorUserId: input.actorUserId,
    action: "guest_shadow.merge_rejected",
    entityType: "user",
    entityId: input.actorUserId,
    diffJson: { reason: input.reason },
    ipAddress: input.ipAddress,
    createdAt: input.nowIso,
  });

  emitSafeAuditLog({
    event: "guest_shadow.merge_rejected",
    outcome: "deny",
    code: "UNVERIFIED_EMAIL_MERGE_FORBIDDEN",
    userId: input.actorUserId ?? undefined,
    requestId: input.requestId,
    timestamp: input.nowIso,
  });

  return {
    ok: false,
    status: 403,
    code: "UNVERIFIED_EMAIL_MERGE_FORBIDDEN",
    message:
      "No es posible vincular o fusionar compras de invitado sin verificación criptográfica del correo electrónico.",
    reason: input.reason,
  };
}
