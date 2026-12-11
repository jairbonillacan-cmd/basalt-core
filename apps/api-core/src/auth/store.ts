/**
 * F1-003 (🔴 Tier Rojo) — Contrato de almacenamiento de identidad y repositorio en memoria
 * alineado 1:1 con `packages/db/src/schema/{identity,organizations,commerce}.ts`.
 * Permite inyectar Drizzle/Hyperdrive en producción y correr tests deterministas en workerd.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import {
  normalizeEmail,
  type AuthAccountRecord,
  type AuthAuditLogRecord,
  type AuthProviderId,
  type AuthSessionRecord,
  type AuthUser,
  type OAuthTransactionRecord,
  type OrganizationMembership,
  type OrganizationRecord,
  type OrgRole,
  type OtpChallengeRecord,
  type PasskeyChallengeRecord,
  type PasskeyRecord,
  type ShadowOrderRecord,
  type ShadowTicketRecord,
  type TrustTier,
} from "./types";

export interface AuthStore {
  // Users
  getUserById(userId: string): AuthUser | null;
  getUserByEmail(email: string): AuthUser | null;
  listUsersByEmail(email: string): readonly AuthUser[];
  createUser(user: AuthUser): AuthUser;
  updateUser(userId: string, patch: Partial<Omit<AuthUser, "id" | "createdAt">>): AuthUser | null;
  deleteShadowUser(userId: string): boolean;
  evictUserAndRepointAccounts?(orphanUserId: string, canonicalUserId: string): void;

  // Sessions
  createSession(session: AuthSessionRecord): AuthSessionRecord;
  getSessionByTokenHash(tokenHash: string): AuthSessionRecord | null;
  revokeSession(sessionId: string, revokedAtIso: string): boolean;
  revokeAllUserSessions(userId: string, revokedAtIso: string): number;
  stampSessionStepUp(sessionId: string, stepUpAtIso: string): AuthSessionRecord | null;

  // Linked provider accounts
  getAccountByProvider(providerId: AuthProviderId, accountId: string): AuthAccountRecord | null;
  upsertAccount(account: AuthAccountRecord): AuthAccountRecord;

  // Passkeys
  getPasskeyByCredentialId(credentialId: string): PasskeyRecord | null;
  listPasskeysByUser(userId: string): readonly PasskeyRecord[];
  savePasskey(passkey: PasskeyRecord): PasskeyRecord;
  updatePasskeyCounter(credentialId: string, nextCounter: number): boolean;
  deletePasskey?(credentialId: string): boolean;

  // Ephemeral challenges & OAuth transactions
  saveOtpChallenge(record: OtpChallengeRecord): void;
  getActiveOtpChallengeByEmail(email: string): OtpChallengeRecord | null;
  incrementOtpAttempts(challengeId: string): OtpChallengeRecord | null;
  reserveOtpAttemptAtomically(
    challengeId: string,
    nowMs: number,
  ):
    | { readonly ok: true; readonly attempts: number; readonly maxAttempts: number }
    | {
        readonly ok: false;
        readonly reason: "not_found" | "expired_or_consumed" | "max_attempts_reached";
        readonly expiresAtMs: number;
      };
  consumeOtpChallengeAtomically(challengeId: string, nowMs: number): boolean;

  savePasskeyChallenge(record: PasskeyChallengeRecord): void;
  consumePasskeyChallengeAtomically(challenge: string, nowMs: number): PasskeyChallengeRecord | null;

  saveOAuthTransaction(record: OAuthTransactionRecord): void;
  consumeOAuthTransactionAtomically(state: string, nowMs: number): OAuthTransactionRecord | null;

  // Turnstile single-use replay guard (SHA-256 token hash -> expiry)
  markTurnstileTokenUsedIfAbsent(tokenHash: string, nowMs: number, ttlMs: number): boolean;
  releaseTurnstileToken?(tokenHash: string): void;

  // Sliding-window rate limiting
  consumeRateLimitSlot(
    bucketKey: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): { readonly allowed: boolean; readonly remaining: number; readonly retryAfterSeconds: number };

  // Organizations & RBAC memberships
  upsertOrganization(org: OrganizationRecord): OrganizationRecord;
  getOrganizationById(orgId: string): OrganizationRecord | null;
  upsertMembership(membership: OrganizationMembership): OrganizationMembership;
  getMembership(userId: string, organizationId: string): OrganizationMembership | null;
  listMembershipsByUser(userId: string): readonly OrganizationMembership[];
  removeMembership(userId: string, organizationId: string): boolean;

  // Guest orders & tickets for shadow reconciliation
  createShadowOrder(order: ShadowOrderRecord): ShadowOrderRecord;
  createShadowTicket(ticket: ShadowTicketRecord): ShadowTicketRecord;
  listOrdersByBuyer(userId: string): readonly ShadowOrderRecord[];
  listTicketsByOwner(userId: string): readonly ShadowTicketRecord[];
  reassignGuestAssetsAtomically(
    fromGuestUserId: string,
    toVerifiedUserId: string,
  ): { readonly movedOrders: number; readonly movedTickets: number };

  // Audit log
  appendAuditLog(entry: AuthAuditLogRecord): AuthAuditLogRecord;
  listAuditLogs(): readonly AuthAuditLogRecord[];
}

const MAX_EPHEMERAL_CHALLENGES = 5_000;
const MAX_TURNSTILE_HASHES = 10_000;
const MAX_RATE_BUCKETS = 20_000;
const MAX_AUDIT_LOGS = 5_000;
const MAX_SESSIONS = 20_000;

function pruneMapByPredicateOrFifo<V>(
  map: Map<string, V>,
  maxSize: number,
  isEvictable: (value: V) => boolean,
): void {
  if (map.size < maxSize) return;
  for (const [key, value] of map.entries()) {
    if (isEvictable(value)) {
      map.delete(key);
    }
  }
  while (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export class InMemoryAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>();
  private readonly sessionsByHash = new Map<string, AuthSessionRecord>();
  private readonly sessionsById = new Map<string, AuthSessionRecord>();
  private readonly accounts = new Map<string, AuthAccountRecord>();
  private readonly passkeys = new Map<string, PasskeyRecord>();
  private readonly otpByEmail = new Map<string, OtpChallengeRecord>();
  private readonly otpById = new Map<string, OtpChallengeRecord>();
  private readonly passkeyChallenges = new Map<string, PasskeyChallengeRecord>();
  private readonly oauthTransactions = new Map<string, OAuthTransactionRecord>();
  private readonly usedTurnstileHashes = new Map<string, number>();
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly organizations = new Map<string, OrganizationRecord>();
  private readonly memberships = new Map<string, OrganizationMembership>();
  private readonly orders = new Map<string, ShadowOrderRecord>();
  private readonly tickets = new Map<string, ShadowTicketRecord>();
  private readonly auditLogs: AuthAuditLogRecord[] = [];

  getUserById(userId: string): AuthUser | null {
    return this.users.get(userId) ?? null;
  }

  getUserByEmail(email: string): AuthUser | null {
    const target = normalizeEmail(email);
    let fallbackShadow: AuthUser | null = null;
    for (const user of this.users.values()) {
      if (user.email && normalizeEmail(user.email) === target) {
        if (!user.isShadowGuest) return user;
        fallbackShadow = user;
      }
    }
    return fallbackShadow;
  }

  listUsersByEmail(email: string): readonly AuthUser[] {
    const target = normalizeEmail(email);
    const matches: AuthUser[] = [];
    for (const user of this.users.values()) {
      if (user.email && normalizeEmail(user.email) === target) {
        matches.push(user);
      }
    }
    return matches;
  }

  createUser(user: AuthUser): AuthUser {
    const normalized: AuthUser = {
      ...user,
      email: user.email ? normalizeEmail(user.email) : null,
    };
    this.users.set(normalized.id, normalized);
    return normalized;
  }

  updateUser(userId: string, patch: Partial<Omit<AuthUser, "id" | "createdAt">>): AuthUser | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    const nextEmail =
      patch.email === undefined ? existing.email : patch.email ? normalizeEmail(patch.email) : null;
    const updated: AuthUser = {
      ...existing,
      ...patch,
      email: nextEmail,
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    this.users.set(userId, updated);
    return updated;
  }

  deleteShadowUser(userId: string): boolean {
    const existing = this.users.get(userId);
    if (!existing || !existing.isShadowGuest) return false;
    return this.users.delete(userId);
  }

  evictUserAndRepointAccounts(orphanUserId: string, canonicalUserId: string): void {
    if (orphanUserId === canonicalUserId) return;
    this.users.delete(orphanUserId);
    for (const [key, acct] of this.accounts.entries()) {
      if (acct.userId === orphanUserId) {
        this.accounts.set(key, { ...acct, userId: canonicalUserId });
      }
    }
  }

  createSession(session: AuthSessionRecord): AuthSessionRecord {
    const nowMs = Date.now();
    if (this.sessionsById.size >= MAX_SESSIONS) {
      for (const [id, existing] of this.sessionsById.entries()) {
        if (existing.revokedAt !== null || Date.parse(existing.expiresAt) <= nowMs) {
          this.sessionsById.delete(id);
          this.sessionsByHash.delete(existing.tokenHash);
        }
      }
      while (this.sessionsById.size >= MAX_SESSIONS) {
        const oldest = this.sessionsById.entries().next().value;
        if (!oldest) break;
        this.sessionsById.delete(oldest[0]);
        this.sessionsByHash.delete(oldest[1].tokenHash);
      }
    }
    this.sessionsById.set(session.id, session);
    this.sessionsByHash.set(session.tokenHash, session);
    return session;
  }

  getSessionByTokenHash(tokenHash: string): AuthSessionRecord | null {
    return this.sessionsByHash.get(tokenHash) ?? null;
  }

  revokeSession(sessionId: string, revokedAtIso: string): boolean {
    const existing = this.sessionsById.get(sessionId);
    if (!existing) return false;
    const updated: AuthSessionRecord = { ...existing, revokedAt: revokedAtIso };
    this.sessionsById.set(sessionId, updated);
    this.sessionsByHash.set(updated.tokenHash, updated);
    return true;
  }

  revokeAllUserSessions(userId: string, revokedAtIso: string): number {
    let count = 0;
    for (const session of this.sessionsById.values()) {
      if (session.userId === userId && session.revokedAt === null) {
        const updated: AuthSessionRecord = { ...session, revokedAt: revokedAtIso };
        this.sessionsById.set(session.id, updated);
        this.sessionsByHash.set(updated.tokenHash, updated);
        count += 1;
      }
    }
    return count;
  }

  stampSessionStepUp(sessionId: string, stepUpAtIso: string): AuthSessionRecord | null {
    const existing = this.sessionsById.get(sessionId);
    if (!existing || existing.revokedAt !== null) return null;
    const updated: AuthSessionRecord = { ...existing, stepUpAt: stepUpAtIso };
    this.sessionsById.set(sessionId, updated);
    this.sessionsByHash.set(updated.tokenHash, updated);
    return updated;
  }

  getAccountByProvider(providerId: AuthProviderId, accountId: string): AuthAccountRecord | null {
    return this.accounts.get(`${providerId}:${accountId}`) ?? null;
  }

  upsertAccount(account: AuthAccountRecord): AuthAccountRecord {
    this.accounts.set(`${account.providerId}:${account.accountId}`, account);
    return account;
  }

  getPasskeyByCredentialId(credentialId: string): PasskeyRecord | null {
    return this.passkeys.get(credentialId) ?? null;
  }

  listPasskeysByUser(userId: string): readonly PasskeyRecord[] {
    const out: PasskeyRecord[] = [];
    for (const pk of this.passkeys.values()) {
      if (pk.userId === userId) out.push(pk);
    }
    return out;
  }

  savePasskey(passkey: PasskeyRecord): PasskeyRecord {
    this.passkeys.set(passkey.credentialId, passkey);
    return passkey;
  }

  updatePasskeyCounter(credentialId: string, nextCounter: number): boolean {
    const existing = this.passkeys.get(credentialId);
    if (!existing) return false;
    this.passkeys.set(credentialId, { ...existing, counter: nextCounter });
    return true;
  }

  deletePasskey(credentialId: string): boolean {
    return this.passkeys.delete(credentialId);
  }

  saveOtpChallenge(record: OtpChallengeRecord): void {
    const emailKey = normalizeEmail(record.email);
    const previous = this.otpByEmail.get(emailKey);
    if (previous) {
      // Invalidar cualquier OTP previo del mismo correo para evitar apilamiento paralelo
      this.otpById.set(previous.id, { ...previous, consumedAtMs: record.createdAtMs });
    }
    pruneMapByPredicateOrFifo(
      this.otpById,
      MAX_EPHEMERAL_CHALLENGES,
      (entry) => entry.consumedAtMs !== null || entry.expiresAtMs <= record.createdAtMs,
    );
    pruneMapByPredicateOrFifo(
      this.otpByEmail,
      MAX_EPHEMERAL_CHALLENGES,
      (entry) => entry.consumedAtMs !== null || entry.expiresAtMs <= record.createdAtMs,
    );
    const normalizedRecord: OtpChallengeRecord = { ...record, email: emailKey };
    this.otpByEmail.set(emailKey, normalizedRecord);
    this.otpById.set(normalizedRecord.id, normalizedRecord);
  }

  getActiveOtpChallengeByEmail(email: string): OtpChallengeRecord | null {
    const latest = this.otpByEmail.get(normalizeEmail(email));
    if (!latest) return null;
    return this.otpById.get(latest.id) ?? null;
  }

  incrementOtpAttempts(challengeId: string): OtpChallengeRecord | null {
    const existing = this.otpById.get(challengeId);
    if (!existing) return null;
    const updated: OtpChallengeRecord = { ...existing, attempts: existing.attempts + 1 };
    this.otpById.set(challengeId, updated);
    if (this.otpByEmail.get(existing.email)?.id === challengeId) {
      this.otpByEmail.set(existing.email, updated);
    }
    return updated;
  }

  reserveOtpAttemptAtomically(
    challengeId: string,
    nowMs: number,
  ):
    | { readonly ok: true; readonly attempts: number; readonly maxAttempts: number }
    | {
        readonly ok: false;
        readonly reason: "not_found" | "expired_or_consumed" | "max_attempts_reached";
        readonly expiresAtMs: number;
      } {
    const existing = this.otpById.get(challengeId);
    if (!existing) {
      return { ok: false, reason: "not_found", expiresAtMs: nowMs };
    }
    if (existing.consumedAtMs !== null || nowMs > existing.expiresAtMs) {
      return { ok: false, reason: "expired_or_consumed", expiresAtMs: existing.expiresAtMs };
    }
    if (existing.attempts >= existing.maxAttempts) {
      return { ok: false, reason: "max_attempts_reached", expiresAtMs: existing.expiresAtMs };
    }
    const nextAttempts = existing.attempts + 1;
    const updated: OtpChallengeRecord = { ...existing, attempts: nextAttempts };
    this.otpById.set(challengeId, updated);
    if (this.otpByEmail.get(existing.email)?.id === challengeId) {
      this.otpByEmail.set(existing.email, updated);
    }
    return { ok: true, attempts: nextAttempts, maxAttempts: existing.maxAttempts };
  }

  consumeOtpChallengeAtomically(challengeId: string, nowMs: number): boolean {
    const existing = this.otpById.get(challengeId);
    if (!existing) return false;
    if (
      existing.consumedAtMs !== null ||
      nowMs > existing.expiresAtMs ||
      existing.attempts > existing.maxAttempts
    ) {
      return false;
    }
    const updated: OtpChallengeRecord = { ...existing, consumedAtMs: nowMs };
    this.otpById.set(challengeId, updated);
    if (this.otpByEmail.get(existing.email)?.id === challengeId) {
      this.otpByEmail.set(existing.email, updated);
    }
    return true;
  }

  savePasskeyChallenge(record: PasskeyChallengeRecord): void {
    const nowMs = Date.now();
    pruneMapByPredicateOrFifo(
      this.passkeyChallenges,
      MAX_EPHEMERAL_CHALLENGES,
      (entry) => entry.consumedAtMs !== null || entry.expiresAtMs <= nowMs,
    );
    this.passkeyChallenges.set(record.challenge, record);
  }

  consumePasskeyChallengeAtomically(
    challenge: string,
    nowMs: number,
  ): PasskeyChallengeRecord | null {
    const existing = this.passkeyChallenges.get(challenge);
    if (!existing) return null;
    if (existing.consumedAtMs !== null || nowMs > existing.expiresAtMs) {
      return null;
    }
    const consumed: PasskeyChallengeRecord = { ...existing, consumedAtMs: nowMs };
    this.passkeyChallenges.set(challenge, consumed);
    return consumed;
  }

  saveOAuthTransaction(record: OAuthTransactionRecord): void {
    const nowMs = Date.now();
    pruneMapByPredicateOrFifo(
      this.oauthTransactions,
      MAX_EPHEMERAL_CHALLENGES,
      (entry) => entry.consumedAtMs !== null || entry.expiresAtMs <= nowMs,
    );
    this.oauthTransactions.set(record.state, record);
  }

  consumeOAuthTransactionAtomically(state: string, nowMs: number): OAuthTransactionRecord | null {
    const existing = this.oauthTransactions.get(state);
    if (!existing) return null;
    if (existing.consumedAtMs !== null || nowMs > existing.expiresAtMs) {
      return null;
    }
    const consumed: OAuthTransactionRecord = { ...existing, consumedAtMs: nowMs };
    this.oauthTransactions.set(state, consumed);
    return consumed;
  }

  markTurnstileTokenUsedIfAbsent(tokenHash: string, nowMs: number, ttlMs: number): boolean {
    const existingExp = this.usedTurnstileHashes.get(tokenHash);
    if (existingExp !== undefined && existingExp > nowMs) {
      return false;
    }
    pruneMapByPredicateOrFifo(
      this.usedTurnstileHashes,
      MAX_TURNSTILE_HASHES,
      (exp) => exp <= nowMs,
    );
    this.usedTurnstileHashes.set(tokenHash, nowMs + ttlMs);
    return true;
  }

  releaseTurnstileToken(tokenHash: string): void {
    this.usedTurnstileHashes.delete(tokenHash);
  }

  consumeRateLimitSlot(
    bucketKey: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): { readonly allowed: boolean; readonly remaining: number; readonly retryAfterSeconds: number } {
    const cutoff = nowMs - windowMs;
    const prev = this.rateBuckets.get(bucketKey) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= limit) {
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldest + windowMs - nowMs);
      this.rateBuckets.set(bucketKey, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    if (!this.rateBuckets.has(bucketKey) && this.rateBuckets.size >= MAX_RATE_BUCKETS) {
      pruneMapByPredicateOrFifo(
        this.rateBuckets,
        MAX_RATE_BUCKETS,
        (timestamps) => timestamps.length === 0 || (timestamps[timestamps.length - 1] ?? 0) <= cutoff,
      );
    }

    active.push(nowMs);
    this.rateBuckets.set(bucketKey, active);
    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterSeconds: 0,
    };
  }

  upsertOrganization(org: OrganizationRecord): OrganizationRecord {
    this.organizations.set(org.id, org);
    return org;
  }

  getOrganizationById(orgId: string): OrganizationRecord | null {
    return this.organizations.get(orgId) ?? null;
  }

  upsertMembership(membership: OrganizationMembership): OrganizationMembership {
    this.memberships.set(`${membership.organizationId}:${membership.userId}`, membership);
    return membership;
  }

  getMembership(userId: string, organizationId: string): OrganizationMembership | null {
    return this.memberships.get(`${organizationId}:${userId}`) ?? null;
  }

  listMembershipsByUser(userId: string): readonly OrganizationMembership[] {
    const out: OrganizationMembership[] = [];
    for (const m of this.memberships.values()) {
      if (m.userId === userId) out.push(m);
    }
    return out;
  }

  removeMembership(userId: string, organizationId: string): boolean {
    return this.memberships.delete(`${organizationId}:${userId}`);
  }

  createShadowOrder(order: ShadowOrderRecord): ShadowOrderRecord {
    const normalized: ShadowOrderRecord = {
      ...order,
      buyerEmail: normalizeEmail(order.buyerEmail),
    };
    this.orders.set(normalized.id, normalized);
    return normalized;
  }

  createShadowTicket(ticket: ShadowTicketRecord): ShadowTicketRecord {
    this.tickets.set(ticket.id, ticket);
    return ticket;
  }

  listOrdersByBuyer(userId: string): readonly ShadowOrderRecord[] {
    const out: ShadowOrderRecord[] = [];
    for (const order of this.orders.values()) {
      if (order.buyerUserId === userId) out.push(order);
    }
    return out;
  }

  listTicketsByOwner(userId: string): readonly ShadowTicketRecord[] {
    const out: ShadowTicketRecord[] = [];
    for (const ticket of this.tickets.values()) {
      if (ticket.ownerUserId === userId) out.push(ticket);
    }
    return out;
  }

  reassignGuestAssetsAtomically(
    fromGuestUserId: string,
    toVerifiedUserId: string,
  ): { readonly movedOrders: number; readonly movedTickets: number } {
    let movedOrders = 0;
    let movedTickets = 0;

    for (const [id, order] of this.orders.entries()) {
      if (order.buyerUserId === fromGuestUserId) {
        this.orders.set(id, { ...order, buyerUserId: toVerifiedUserId });
        movedOrders += 1;
      }
    }

    for (const [id, ticket] of this.tickets.entries()) {
      if (ticket.ownerUserId === fromGuestUserId) {
        this.tickets.set(id, { ...ticket, ownerUserId: toVerifiedUserId });
        movedTickets += 1;
      }
    }

    return { movedOrders, movedTickets };
  }

  appendAuditLog(entry: AuthAuditLogRecord): AuthAuditLogRecord {
    if (this.auditLogs.length >= MAX_AUDIT_LOGS) {
      this.auditLogs.splice(0, this.auditLogs.length - MAX_AUDIT_LOGS + 1);
    }
    this.auditLogs.push(entry);
    return entry;
  }

  listAuditLogs(): readonly AuthAuditLogRecord[] {
    return [...this.auditLogs];
  }
}

/**
 * Helper determinista para sembrar un Guest Shadow User con órdenes/boletos en tests o checkout Guest-First.
 */
export function seedGuestShadowBuyer(
  store: AuthStore,
  input: {
    readonly email: string;
    readonly fullName?: string | undefined;
    readonly organizationId?: string | undefined;
    readonly eventId?: string | undefined;
    readonly ticketCount?: number | undefined;
    readonly nowIso?: string | undefined;
  },
): {
  readonly guestUser: AuthUser;
  readonly order: ShadowOrderRecord;
  readonly tickets: readonly ShadowTicketRecord[];
} {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const normalizedEmail = normalizeEmail(input.email);
  const existing = store.getUserByEmail(normalizedEmail);
  const guestUser =
    existing && existing.isShadowGuest
      ? existing
      : store.createUser({
          id: generateUuidV7(),
          email: normalizedEmail,
          emailVerified: false,
          phoneE164: null,
          phoneVerified: false,
          fullName: input.fullName ?? "Asistente Invitado",
          avatarUrl: null,
          isShadowGuest: true,
          locale: "es-MX",
          createdAt: nowIso,
          updatedAt: nowIso,
        });

  const orderId = generateUuidV7();
  const orgId = input.organizationId ?? generateUuidV7();
  const eventId = input.eventId ?? generateUuidV7();
  const order = store.createShadowOrder({
    id: orderId,
    orderCode: `EV-${orderId.slice(0, 8).toUpperCase()}`,
    eventId,
    organizationId: orgId,
    buyerUserId: guestUser.id,
    buyerEmail: normalizedEmail,
    status: "paid",
    createdAt: nowIso,
  });

  const count = input.ticketCount ?? 1;
  const tickets: ShadowTicketRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const ticketId = generateUuidV7();
    tickets.push(
      store.createShadowTicket({
        id: ticketId,
        orderId: order.id,
        eventId,
        ownerUserId: guestUser.id,
        serialCode: `TKT-${ticketId.slice(0, 8).toUpperCase()}`,
        status: "valid",
      }),
    );
  }

  return { guestUser, order, tickets };
}

export function createOrgWithRole(
  store: AuthStore,
  input: {
    readonly id?: string | undefined;
    readonly slug: string;
    readonly displayName: string;
    readonly trustTier?: TrustTier | undefined;
    readonly userId: string;
    readonly role: OrgRole;
  },
): { readonly org: OrganizationRecord; readonly membership: OrganizationMembership } {
  const org = store.upsertOrganization({
    id: input.id ?? generateUuidV7(),
    slug: input.slug,
    displayName: input.displayName,
    trustTier: input.trustTier ?? "tier_2",
  });
  const membership = store.upsertMembership({
    id: generateUuidV7(),
    organizationId: org.id,
    userId: input.userId,
    role: input.role,
    createdAt: new Date().toISOString(),
  });
  return { org, membership };
}
