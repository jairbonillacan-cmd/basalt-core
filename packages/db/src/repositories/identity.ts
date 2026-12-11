import { and, eq, sql } from "drizzle-orm";
import { withRlsContext, type AnyEventosPgDb } from "../client";
import { authAccounts, authSessions, passkeys } from "../schema/identity";
import {
  extractExecuteRows,
  readBigIntField,
  readBooleanField,
  readBytesField,
  readIntField,
  readIsoDateField,
  readNullableStringArrayField,
  readNullableStringField,
  readStringField,
} from "./row-utils";

export interface PgUserRecord {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly emailVerified: boolean;
  readonly phoneE164: string | null;
  readonly isShadowGuest: boolean;
  readonly locale: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface UpsertPgUserInput {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly emailVerified: boolean;
  readonly isShadowGuest: boolean;
  readonly phoneE164?: string | null;
}

export interface PgResolvedSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly email: string;
  readonly fullName: string;
  readonly emailVerified: boolean;
  readonly isShadowGuest: boolean;
  readonly expiresAtIso: string;
}

export interface PgPasskeyLookup {
  readonly id: string;
  readonly userId: string;
  readonly credentialId: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly counter: bigint;
  readonly deviceType: string;
  readonly backedUp: boolean;
  readonly transports: readonly string[] | null;
}

export async function upsertUserAccountPg(
  writeDb: AnyEventosPgDb,
  input: UpsertPgUserInput,
): Promise<PgUserRecord> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT id, email, full_name, email_verified, phone_e164, is_shadow_guest, locale, created_at, updated_at
      FROM app_private.upsert_user_account(
        ${input.id}::uuid,
        ${input.email},
        ${input.fullName},
        ${input.emailVerified},
        ${input.isShadowGuest},
        ${input.phoneE164 ?? null}
      )
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) {
      throw new Error("app_private.upsert_user_account returned no rows.");
    }
    return {
      id: readStringField(row, "id"),
      email: readStringField(row, "email"),
      fullName: readStringField(row, "full_name"),
      emailVerified: readBooleanField(row, "email_verified"),
      phoneE164: readNullableStringField(row, "phone_e164"),
      isShadowGuest: readBooleanField(row, "is_shadow_guest"),
      locale: readStringField(row, "locale"),
      createdAtIso: readIsoDateField(row, "created_at"),
      updatedAtIso: readIsoDateField(row, "updated_at"),
    };
  });
}

export async function createAuthSessionPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly tokenHash: string;
    readonly ipAddress?: string | null;
    readonly userAgent?: string | null;
    readonly expiresAt: Date;
  },
): Promise<void> {
  await withRlsContext(writeDb, { userId: input.userId }, async (tx) => {
    await tx.insert(authSessions).values({
      id: input.id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      expiresAt: input.expiresAt,
    });
  });
}

export async function resolveSessionByTokenHashPg(
  writeDb: AnyEventosPgDb,
  tokenHash: string,
  nowIso: string = new Date().toISOString(),
): Promise<PgResolvedSession | null> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT session_id, user_id, email, full_name, email_verified, is_shadow_guest, expires_at
      FROM app_private.resolve_session_by_token_hash(${tokenHash}, ${nowIso}::timestamptz)
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return null;
    return {
      sessionId: readStringField(row, "session_id"),
      userId: readStringField(row, "user_id"),
      email: readStringField(row, "email"),
      fullName: readStringField(row, "full_name"),
      emailVerified: readBooleanField(row, "email_verified"),
      isShadowGuest: readBooleanField(row, "is_shadow_guest"),
      expiresAtIso: readIsoDateField(row, "expires_at"),
    };
  });
}

export async function revokeAuthSessionPg(
  writeDb: AnyEventosPgDb,
  userId: string,
  sessionId: string,
  revokedAt: Date = new Date(),
): Promise<void> {
  await withRlsContext(writeDb, { userId }, async (tx) => {
    await tx
      .update(authSessions)
      .set({ revokedAt })
      .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)));
  });
}

export async function upsertAuthAccountPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly providerId: "google" | "apple" | "email_otp" | "whatsapp_otp";
    readonly accountId: string;
  },
): Promise<void> {
  await withRlsContext(writeDb, { userId: input.userId }, async (tx) => {
    await tx
      .insert(authAccounts)
      .values({
        id: input.id,
        userId: input.userId,
        providerId: input.providerId,
        accountId: input.accountId,
      })
      .onConflictDoNothing();
  });
}

export async function savePasskeyPg(
  writeDb: AnyEventosPgDb,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly credentialId: Uint8Array;
    readonly publicKey: Uint8Array;
    readonly counter: bigint;
    readonly deviceType: string;
    readonly backedUp: boolean;
    readonly transports?: readonly string[] | null;
    readonly name?: string | null;
  },
): Promise<void> {
  await withRlsContext(writeDb, { userId: input.userId }, async (tx) => {
    await tx.insert(passkeys).values({
      id: input.id,
      userId: input.userId,
      credentialId: input.credentialId,
      publicKey: input.publicKey,
      counter: input.counter,
      deviceType: input.deviceType,
      backedUp: input.backedUp,
      transports: input.transports ? [...input.transports] : null,
      name: input.name ?? null,
    });
  });
}

export async function lookupPasskeyByCredentialIdPg(
  writeDb: AnyEventosPgDb,
  credentialId: Uint8Array,
): Promise<PgPasskeyLookup | null> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT id, user_id, credential_id, public_key, counter, device_type, backed_up, transports
      FROM app_private.lookup_passkey_by_credential_id(${credentialId})
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return null;
    return {
      id: readStringField(row, "id"),
      userId: readStringField(row, "user_id"),
      credentialId: readBytesField(row, "credential_id"),
      publicKey: readBytesField(row, "public_key"),
      counter: readBigIntField(row, "counter"),
      deviceType: readStringField(row, "device_type"),
      backedUp: readBooleanField(row, "backed_up"),
      transports: readNullableStringArrayField(row, "transports"),
    };
  });
}

export interface PgPasskeyWithUserLookup extends PgPasskeyLookup {
  readonly userEmail: string;
  readonly userFullName: string;
  readonly userEmailVerified: boolean;
  readonly userIsShadowGuest: boolean;
  readonly userLocale: string;
  readonly createdAtIso: string;
}

export async function lookupPasskeyWithUserByCredentialIdPg(
  writeDb: AnyEventosPgDb,
  credentialId: Uint8Array,
): Promise<PgPasskeyWithUserLookup | null> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT
        id,
        user_id,
        credential_id,
        public_key,
        counter,
        device_type,
        backed_up,
        transports,
        user_email,
        user_full_name,
        user_email_verified,
        user_is_shadow_guest,
        user_locale,
        created_at
      FROM app_private.lookup_passkey_with_user(${credentialId})
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return null;
    return {
      id: readStringField(row, "id"),
      userId: readStringField(row, "user_id"),
      credentialId: readBytesField(row, "credential_id"),
      publicKey: readBytesField(row, "public_key"),
      counter: readBigIntField(row, "counter"),
      deviceType: readStringField(row, "device_type"),
      backedUp: readBooleanField(row, "backed_up"),
      transports: readNullableStringArrayField(row, "transports"),
      userEmail: readStringField(row, "user_email"),
      userFullName: readStringField(row, "user_full_name"),
      userEmailVerified: readBooleanField(row, "user_email_verified"),
      userIsShadowGuest: readBooleanField(row, "user_is_shadow_guest"),
      userLocale: readStringField(row, "user_locale"),
      createdAtIso: readIsoDateField(row, "created_at"),
    };
  });
}

export async function updatePasskeyCounterPg(
  writeDb: AnyEventosPgDb,
  credentialId: Uint8Array,
  nextCounter: bigint,
): Promise<boolean> {
  return withRlsContext(writeDb, {}, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT app_private.update_passkey_counter(${credentialId}, ${nextCounter}::bigint) AS updated
    `);
    const row = extractExecuteRows(raw)[0];
    return row ? readBooleanField(row, "updated") : false;
  });
}

export async function reconcileShadowGuestPg(
  writeDb: AnyEventosPgDb,
  email: string,
  verifiedUserId: string,
): Promise<{ readonly movedOrders: number; readonly movedTickets: number }> {
  return withRlsContext(writeDb, { userId: verifiedUserId }, async (tx) => {
    const raw = await tx.execute(sql`
      SELECT moved_orders, moved_tickets
      FROM app_private.reconcile_shadow_guest(${email}, ${verifiedUserId}::uuid)
    `);
    const row = extractExecuteRows(raw)[0];
    if (!row) return { movedOrders: 0, movedTickets: 0 };
    return {
      movedOrders: readIntField(row, "moved_orders"),
      movedTickets: readIntField(row, "moved_tickets"),
    };
  });
}
