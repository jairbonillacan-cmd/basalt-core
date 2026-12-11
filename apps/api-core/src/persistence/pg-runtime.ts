/**
 * Dual Hyperdrive PostgreSQL 17 runtime bridge for `apps/api-core`.
 * - Per-request connection lifecycle (`createWriteDb` / `createReadDb` + guaranteed `close()` in `finally`).
 * - Strictly disables demo data seeding outside `development` / `test`.
 * - Enforces fail-closed persistence posture in `staging` / `production` when `HYPERDRIVE_WRITE` is absent.
 * - Full multi-isolate Auth + RBAC + Orgs + Events + Checkout + Webhook + Ed25519 Tickets write/read-through.
 */

import {
  claimAndSettleOrderWebhookPg,
  createAuthSessionPg,
  createEventWithCatalogPg,
  createOrganizationWithOwnerPg,
  createPaidBoxOfficeOrderPg,
  createPendingOrderWithItemsPg,
  createReadDb,
  createRpLinkPg,
  createVenuePg,
  createWriteDb,
  deletePaymentAccountPg,
  getActiveRpLinkByCodePg,
  getOrganizationBySlugPg,
  getPaidOrderItemsForFulfillmentPg,
  issueTicketForPaidOrderPg,
  listPublicCatalogEventsPg,
  listTicketsByOwnerPg,
  listUserMembershipsPg,
  lookupPasskeyWithUserByCredentialIdPg,
  reconcileShadowGuestPg,
  resolveSessionByTokenHashPg,
  revokeAuthSessionPg,
  revokeOrderTicketsFromWebhookPg,
  savePasskeyPg,
  settleFreeOrderPg,
  updateEventStatusPg,
  updateOrganizationProfilePg,
  updatePasskeyCounterPg,
  upsertAuthAccountPg,
  upsertPaymentAccountPg,
  upsertUserAccountPg,
  voidBoxOfficeOrderPg,
  type AnyEventosPgDb,
  type PgPublicCatalogRow,
} from "@eventos/db";
import {
  decodeBase64UrlStrict,
  encodeBase64Url,
  formatTicketQrPayload,
  generateUuidV7,
  parseTicketQrPayload,
} from "@eventos/ticketing-domain";
import type { AuthPgBridge, AuthPgMembershipRow } from "../auth/service";
import {
  readOptionalEnvValue,
  type AuthUser,
  type OrgRole,
  type PasskeyRecord,
  type TrustTier,
} from "../auth/types";

export interface InjectedPgHandles {
  readonly writeDb?: AnyEventosPgDb | undefined;
  readonly readDb?: AnyEventosPgDb | undefined;
}

type PersistenceMode = "hyperdrive_pg17" | "injected_pg17" | "memory_dev" | "unconfigured";

export function isLocalDevOrTestEnv(envName: string): boolean {
  return envName === "development" || envName === "test";
}

export function resolvePersistenceMode(
  env: Env | undefined,
  injected?: InjectedPgHandles,
): PersistenceMode {
  if (injected?.writeDb) return "injected_pg17";
  if (env?.HYPERDRIVE_WRITE?.connectionString) return "hyperdrive_pg17";
  const envName = typeof env?.ENVIRONMENT === "string" ? env.ENVIRONMENT.trim() : "production";
  if (isLocalDevOrTestEnv(envName)) return "memory_dev";
  return "unconfigured";
}

function isPgActive(env: Env | undefined, injected?: InjectedPgHandles): boolean {
  const mode = resolvePersistenceMode(env, injected);
  return mode === "hyperdrive_pg17" || mode === "injected_pg17";
}

async function withPgWrite<T>(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  fn: (db: AnyEventosPgDb) => Promise<T>,
): Promise<T | null> {
  if (injected?.writeDb) {
    return fn(injected.writeDb);
  }
  const binding = env?.HYPERDRIVE_WRITE;
  if (!binding?.connectionString) {
    return null;
  }
  const handle = createWriteDb(binding, { max: 5, connectTimeoutSeconds: 10 });
  try {
    return await fn(handle.db);
  } finally {
    await handle.close();
  }
}

async function withPgRead<T>(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  fn: (db: AnyEventosPgDb) => Promise<T>,
): Promise<T | null> {
  if (injected?.readDb) {
    return fn(injected.readDb);
  }
  if (injected?.writeDb) {
    return fn(injected.writeDb);
  }
  const binding = env?.HYPERDRIVE_READ ?? env?.HYPERDRIVE_WRITE;
  if (!binding?.connectionString) {
    return null;
  }
  const handle = env?.HYPERDRIVE_READ
    ? createReadDb(binding, { max: 5, connectTimeoutSeconds: 10 })
    : createWriteDb(binding, { max: 5, connectTimeoutSeconds: 10 });
  try {
    return await fn(handle.db);
  } finally {
    await handle.close();
  }
}

function toTrustTier(raw: string): TrustTier {
  if (raw === "tier_3" || raw === "tier_2" || raw === "tier_1" || raw === "suspended") {
    return raw;
  }
  return "tier_1";
}

export function parsePgOrgRole(raw: string): OrgRole {
  if (
    raw === "owner" ||
    raw === "admin" ||
    raw === "finance" ||
    raw === "promoter_manager" ||
    raw === "promoter" ||
    raw === "gate_supervisor" ||
    raw === "staff_door" ||
    raw === "rp"
  ) {
    return raw;
  }
  throw new Error(`Unrecognized organization role from PostgreSQL: ${raw}`);
}

const QR_KEY_ENVELOPE_VERSION = 1;
const QR_KEY_HKDF_SALT_BYTES = 16;
const QR_KEY_AES_GCM_IV_BYTES = 12;
const QR_KEY_AES_GCM_TAG_BYTES = 16;
const QR_KEY_MIN_KEK_BYTES = 32;
const QR_KEY_HKDF_INFO = "eventos.now:event-qr-ed25519:aes-256-gcm:v1";
const TEXT_ENCODER = new TextEncoder();
let devEphemeralQrKek: string | null = null;

function toOwnedArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function buildEventQrKeyAad(organizationId: string, eventId: string): Uint8Array<ArrayBuffer> {
  return toOwnedArrayBufferBytes(TEXT_ENCODER.encode(`${organizationId}:${eventId}:qr-ed25519:v1`));
}

async function deriveEventQrAesKey(
  masterKek: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const kekBytes = toOwnedArrayBufferBytes(TEXT_ENCODER.encode(masterKek));
  if (kekBytes.byteLength < QR_KEY_MIN_KEK_BYTES) {
    throw new Error("ED25519_MASTER_KEK_TOO_SHORT");
  }
  const baseKey = await globalThis.crypto.subtle.importKey("raw", kekBytes, "HKDF", false, [
    "deriveKey",
  ]);
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: toOwnedArrayBufferBytes(TEXT_ENCODER.encode(QR_KEY_HKDF_INFO)),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

function resolveEventQrMasterKek(env: Env | undefined): string {
  const configured =
    readOptionalEnvValue(env, "ED25519_MASTER_KEK") ??
    readOptionalEnvValue(env, "OAUTH_TOKEN_ENCRYPTION_KEY");
  if (configured) {
    if (TEXT_ENCODER.encode(configured).byteLength < QR_KEY_MIN_KEK_BYTES) {
      throw new Error("ED25519_MASTER_KEK_TOO_SHORT");
    }
    return configured;
  }
  const envName = typeof env?.ENVIRONMENT === "string" ? env.ENVIRONMENT.trim() : "production";
  if (!isLocalDevOrTestEnv(envName)) {
    throw new Error("ED25519_MASTER_KEK_MISSING");
  }
  if (!devEphemeralQrKek) {
    const raw = new Uint8Array(32);
    globalThis.crypto.getRandomValues(raw);
    devEphemeralQrKek = encodeBase64Url(raw);
  }
  return devEphemeralQrKek;
}

async function encryptEventQrPrivateKey(input: {
  readonly masterKek: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly pkcs8PrivateKeyBytes: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (input.pkcs8PrivateKeyBytes.byteLength < 32) {
    throw new Error("INVALID_ED25519_PRIVATE_KEY_LENGTH");
  }
  const salt = new Uint8Array(new ArrayBuffer(QR_KEY_HKDF_SALT_BYTES));
  const iv = new Uint8Array(new ArrayBuffer(QR_KEY_AES_GCM_IV_BYTES));
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const key = await deriveEventQrAesKey(input.masterKek, salt, "encrypt");
  const aad = buildEventQrKeyAad(input.organizationId, input.eventId);
  const encryptedBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: QR_KEY_AES_GCM_TAG_BYTES * 8,
    },
    key,
    toOwnedArrayBufferBytes(input.pkcs8PrivateKeyBytes),
  );
  const encryptedBytes = new Uint8Array(encryptedBuf);
  const envelope = new Uint8Array(
    new ArrayBuffer(1 + QR_KEY_HKDF_SALT_BYTES + QR_KEY_AES_GCM_IV_BYTES + encryptedBytes.byteLength),
  );
  envelope[0] = QR_KEY_ENVELOPE_VERSION;
  envelope.set(salt, 1);
  envelope.set(iv, 1 + QR_KEY_HKDF_SALT_BYTES);
  envelope.set(encryptedBytes, 1 + QR_KEY_HKDF_SALT_BYTES + QR_KEY_AES_GCM_IV_BYTES);
  return envelope;
}

export async function decryptEventQrPrivateKey(input: {
  readonly masterKek: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly ciphertext: Uint8Array;
}): Promise<Uint8Array> {
  const minBytes = 1 + QR_KEY_HKDF_SALT_BYTES + QR_KEY_AES_GCM_IV_BYTES + QR_KEY_AES_GCM_TAG_BYTES + 32;
  if (input.ciphertext.byteLength < minBytes || input.ciphertext[0] !== QR_KEY_ENVELOPE_VERSION) {
    throw new Error("INVALID_EVENT_QR_KEY_ENVELOPE");
  }
  const salt = toOwnedArrayBufferBytes(input.ciphertext.subarray(1, 1 + QR_KEY_HKDF_SALT_BYTES));
  const iv = toOwnedArrayBufferBytes(
    input.ciphertext.subarray(
      1 + QR_KEY_HKDF_SALT_BYTES,
      1 + QR_KEY_HKDF_SALT_BYTES + QR_KEY_AES_GCM_IV_BYTES,
    ),
  );
  const payload = toOwnedArrayBufferBytes(
    input.ciphertext.subarray(1 + QR_KEY_HKDF_SALT_BYTES + QR_KEY_AES_GCM_IV_BYTES),
  );
  const key = await deriveEventQrAesKey(input.masterKek, salt, "decrypt");
  const aad = buildEventQrKeyAad(input.organizationId, input.eventId);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: QR_KEY_AES_GCM_TAG_BYTES * 8,
    },
    key,
    payload,
  );
  return new Uint8Array(plainBuf);
}

function toDbAuthProvider(
  providerId: string,
): "email_otp" | "google" | "apple" | "whatsapp_otp" {
  if (providerId === "google" || providerId === "apple" || providerId === "whatsapp_otp") {
    return providerId;
  }
  return "email_otp";
}

function toPgEventStatus(
  status: string,
): "draft" | "published" | "sold_out" | "cancelled" | "past" {
  if (status === "published") return "published";
  if (status === "ended") return "past";
  if (status === "cancelled") return "cancelled";
  return "draft";
}

function toPgCategorySlug(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  const allowed = new Set([
    "musica",
    "comedia",
    "networking",
    "teatro",
    "congresos",
    "festivales",
    "experiencias",
  ]);
  return allowed.has(normalized) ? normalized : "musica";
}

export function createAuthPgBridge(injected?: InjectedPgHandles): AuthPgBridge {
  return {
    isActive(env?: Env): boolean {
      return isPgActive(env, injected);
    },

    async upsertVerifiedUserAndAccount(input) {
      if (!input.user.email) return null;
      const userEmail = input.user.email;
      return withPgWrite(input.env, injected, async (db) => {
        const pgUser = await upsertUserAccountPg(db, {
          id: input.user.id,
          email: userEmail,
          fullName: input.user.fullName,
          emailVerified: input.user.emailVerified,
          isShadowGuest: input.user.isShadowGuest,
          phoneE164: input.user.phoneE164,
        });

        if (input.providerId && input.providerAccountId) {
          await upsertAuthAccountPg(db, {
            id: generateUuidV7(),
            userId: pgUser.id,
            providerId: toDbAuthProvider(input.providerId),
            accountId: input.providerAccountId,
          });
        }

        let movedOrders = 0;
        let movedTickets = 0;
        if (input.reconcileGuestEmail && pgUser.emailVerified && !pgUser.isShadowGuest) {
          const reconciled = await reconcileShadowGuestPg(db, input.reconcileGuestEmail, pgUser.id);
          movedOrders = reconciled.movedOrders;
          movedTickets = reconciled.movedTickets;
        }

        const canonicalUser: AuthUser = {
          id: pgUser.id,
          email: pgUser.email,
          emailVerified: pgUser.emailVerified,
          phoneE164: pgUser.phoneE164,
          phoneVerified: input.user.phoneVerified,
          fullName: pgUser.fullName,
          avatarUrl: input.user.avatarUrl,
          isShadowGuest: pgUser.isShadowGuest,
          locale: pgUser.locale,
          createdAt: pgUser.createdAtIso,
          updatedAt: pgUser.updatedAtIso,
        };

        return { user: canonicalUser, movedOrders, movedTickets };
      });
    },

    async persistSession(input) {
      const done = await withPgWrite(input.env, injected, async (db) => {
        await createAuthSessionPg(db, {
          id: input.session.id,
          userId: input.session.userId,
          tokenHash: input.session.tokenHash,
          ipAddress: input.session.ipAddress,
          userAgent: input.session.userAgent,
          expiresAt: new Date(input.session.expiresAt),
        });
        return true;
      });
      return done === true;
    },

    async resolveSessionByTokenHash(input) {
      return withPgWrite(input.env, injected, async (db) => {
        const resolved = await resolveSessionByTokenHashPg(db, input.tokenHash, input.nowIso);
        if (!resolved) return null;
        const user: AuthUser = {
          id: resolved.userId,
          email: resolved.email,
          emailVerified: resolved.emailVerified,
          phoneE164: null,
          phoneVerified: false,
          fullName: resolved.fullName,
          avatarUrl: null,
          isShadowGuest: resolved.isShadowGuest,
          locale: "es-MX",
          createdAt: input.nowIso,
          updatedAt: input.nowIso,
        };
        return {
          sessionId: resolved.sessionId,
          user,
          expiresAtIso: resolved.expiresAtIso,
        };
      });
    },

    async revokeSession(input) {
      const done = await withPgWrite(input.env, injected, async (db) => {
        await revokeAuthSessionPg(db, input.userId, input.sessionId);
        return true;
      });
      return done === true;
    },

    async savePasskey(input) {
      const done = await withPgWrite(input.env, injected, async (db) => {
        const credBytes = decodeBase64UrlStrict(input.passkey.credentialId);
        const pubBytes = decodeBase64UrlStrict(input.passkey.publicKeySpkiB64Url);
        if (!credBytes || !pubBytes) return false;
        await savePasskeyPg(db, {
          id: input.passkey.id,
          userId: input.passkey.userId,
          credentialId: credBytes,
          publicKey: pubBytes,
          counter: BigInt(input.passkey.counter),
          deviceType: input.passkey.deviceType,
          backedUp: input.passkey.backedUp,
          transports: input.passkey.transports,
          name: input.passkey.name,
        });
        return true;
      });
      return done === true;
    },

    async lookupPasskeyWithUser(input) {
      const credBytes = decodeBase64UrlStrict(input.credentialId);
      if (!credBytes) return null;
      return withPgWrite(input.env, injected, async (db) => {
        const row = await lookupPasskeyWithUserByCredentialIdPg(db, credBytes);
        if (!row) return null;
        const algorithm: PasskeyRecord["algorithm"] =
          row.publicKey.byteLength === 44 ? "EdDSA" : "ES256";
        const deviceType: PasskeyRecord["deviceType"] =
          row.deviceType === "singleDevice" ? "singleDevice" : "multiDevice";
        const safeCounter =
          row.counter >= 0n && row.counter <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(row.counter)
            : 0;
        const passkey: PasskeyRecord = {
          id: row.id,
          userId: row.userId,
          credentialId: encodeBase64Url(row.credentialId),
          publicKeySpkiB64Url: encodeBase64Url(row.publicKey),
          algorithm,
          counter: safeCounter,
          deviceType,
          backedUp: row.backedUp,
          transports: row.transports ?? [],
          name: null,
          createdAt: row.createdAtIso,
        };
        const user: AuthUser = {
          id: row.userId,
          email: row.userEmail,
          emailVerified: row.userEmailVerified,
          phoneE164: null,
          phoneVerified: false,
          fullName: row.userFullName,
          avatarUrl: null,
          isShadowGuest: row.userIsShadowGuest,
          locale: row.userLocale,
          createdAt: row.createdAtIso,
          updatedAt: row.createdAtIso,
        };
        return { passkey, user };
      });
    },

    async updatePasskeyCounter(input) {
      const credBytes = decodeBase64UrlStrict(input.credentialId);
      if (!credBytes || !Number.isSafeInteger(input.nextCounter) || input.nextCounter < 0) {
        return false;
      }
      const done = await withPgWrite(input.env, injected, (db) =>
        updatePasskeyCounterPg(db, credBytes, BigInt(input.nextCounter)),
      );
      return done === true;
    },

    async reconcileShadowGuest(input) {
      return withPgWrite(input.env, injected, (db) =>
        reconcileShadowGuestPg(db, input.email, input.verifiedUserId),
      );
    },

    async listUserMemberships(input) {
      return withPgWrite(input.env, injected, async (db) => {
        const rows = await listUserMembershipsPg(db, input.userId);
        const mapped: AuthPgMembershipRow[] = rows.map((row) => ({
          membershipId: row.membershipId,
          organizationId: row.organizationId,
          slug: row.organizationSlug,
          displayName: row.organizationDisplayName,
          role: parsePgOrgRole(row.role),
          trustTier: toTrustTier(row.trustTier),
        }));
        return mapped;
      });
    },

    async countActiveTicketsByUser(input) {
      return withPgWrite(input.env, injected, async (db) => {
        const rows = await listTicketsByOwnerPg(db, input.userId);
        return rows.filter((t) => t.status === "valid").length;
      });
    },
  };
}

export async function readPublicCatalogFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  filters: {
    readonly citySlug?: string;
    readonly categorySlug?: string;
    readonly includePast?: boolean;
    readonly limit?: number;
  },
): Promise<readonly PgPublicCatalogRow[] | null> {
  return withPgRead(env, injected, (db) => listPublicCatalogEventsPg(db, filters));
}

export interface PgWalletTicketDto {
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly startsAtIso: string;
  readonly serialCode: string;
  readonly holderName: string;
  readonly tierName: string;
  readonly subtotalCents: number;
  readonly status: string;
  readonly qrKeyVersion: number;
  readonly qrNonceB64Url: string;
  readonly qrPayload: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export async function readUserTicketsFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  userId: string,
): Promise<readonly PgWalletTicketDto[] | null> {
  return withPgWrite(env, injected, async (db) => {
    const rows = await listTicketsByOwnerPg(db, userId);
    return rows.map((row) => ({
      ticketId: row.ticketId,
      orderId: row.orderId,
      eventId: row.eventId,
      eventSlug: row.eventSlug,
      eventTitle: row.eventTitle,
      startsAtIso: row.startsAtIso,
      serialCode: row.serialCode,
      holderName: row.holderName,
      tierName: row.tierName,
      subtotalCents: Number(row.unitPriceCents),
      status: row.status,
      qrKeyVersion: row.qrKeyVersion,
      qrNonceB64Url: encodeBase64Url(row.qrNonce),
      qrPayload: formatTicketQrPayload({
        ticketId: row.ticketId,
        eventId: row.eventId,
        keyVersion: row.qrKeyVersion,
        nonceBytes: row.qrNonce,
        signatureBytes: row.qrSignature,
      }),
      createdAtIso: row.createdAtIso,
      updatedAtIso: row.updatedAtIso,
    }));
  });
}

export async function persistOrganizationCreatedToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly organizationId: string;
    readonly memberId: string;
    readonly slug: string;
    readonly displayName: string;
    readonly bio?: string | null;
    readonly supportWhatsapp?: string | null;
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, async (db) => {
    await createOrganizationWithOwnerPg(db, {
      userId: input.userId,
      organizationId: input.organizationId,
      memberId: input.memberId,
      slug: input.slug,
      displayName: input.displayName,
    });
    if (input.bio || input.supportWhatsapp) {
      await updateOrganizationProfilePg(
        db,
        { userId: input.userId, orgId: input.organizationId },
        {
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          ...(input.supportWhatsapp !== undefined ? { supportWhatsapp: input.supportWhatsapp } : {}),
        },
      );
    }
    return true;
  });
  return res === true;
}

export async function persistOrganizationProfileToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly orgId: string;
    readonly displayName?: string;
    readonly bio?: string | null;
    readonly supportWhatsapp?: string | null;
    readonly legalName?: string | null;
    readonly rfc?: string | null;
    readonly taxRegimeCode?: string | null;
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, (db) =>
    updateOrganizationProfilePg(
      db,
      { userId: input.userId, orgId: input.orgId },
      {
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.bio !== undefined ? { bio: input.bio } : {}),
        ...(input.supportWhatsapp !== undefined ? { supportWhatsapp: input.supportWhatsapp } : {}),
        ...(input.legalName !== undefined ? { legalName: input.legalName } : {}),
        ...(input.rfc !== undefined ? { rfc: input.rfc } : {}),
        ...(input.taxRegimeCode !== undefined ? { taxRegimeCode: input.taxRegimeCode } : {}),
      },
    ),
  );
  return res === true;
}

export async function persistPaymentAccountToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly id: string;
    readonly organizationId: string;
    readonly provider: "stripe_connect" | "mercadopago";
    readonly externalAccountId: string;
    readonly oauthTokensEnc?: Uint8Array | null;
    readonly chargesEnabled: boolean;
    readonly payoutsEnabled: boolean;
    readonly speiEnabled: boolean;
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, async (db) => {
    await upsertPaymentAccountPg(
      db,
      { userId: input.userId, orgId: input.organizationId },
      {
        id: input.id,
        provider: input.provider,
        externalAccountId: input.externalAccountId,
        oauthTokensEnc: input.oauthTokensEnc ?? null,
        chargesEnabled: input.chargesEnabled,
        payoutsEnabled: input.payoutsEnabled,
        speiEnabled: input.speiEnabled,
      },
    );
    return true;
  });
  return res === true;
}

export async function deletePaymentAccountFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly orgId: string;
    readonly provider: "stripe_connect" | "mercadopago";
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, (db) =>
    deletePaymentAccountPg(db, { userId: input.userId, orgId: input.orgId }, input.provider),
  );
  return res === true;
}

export async function persistStudioEventToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly isNew: boolean;
    readonly eventId: string;
    readonly organizationId: string;
    readonly slug: string;
    readonly title: string;
    readonly subtitle?: string | null;
    readonly category: string;
    readonly city: string;
    readonly venueName: string;
    readonly startsAtIso: string;
    readonly status: string;
    readonly qrPublicKeyB64: string;
    readonly qrPrivateKeyPkcs8Bytes: Uint8Array;
    readonly tiers: readonly {
      readonly id: string;
      readonly kind: "general" | "seated" | "table" | "cortesia" | "addon";
      readonly name: string;
      readonly priceCents: bigint;
      readonly capacity: number;
      readonly status?: "scheduled" | "active" | "sold_out" | "paused" | "ended";
    }[];
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, async (db) => {
    const pgStatus = toPgEventStatus(input.status);
    if (!input.isNew) {
      const updated = await updateEventStatusPg(
        db,
        { userId: input.userId, orgId: input.organizationId },
        {
          eventId: input.eventId,
          title: input.title,
          status: pgStatus,
          tiers: input.tiers.map((tier) => ({
            id: tier.id,
            name: tier.name,
            priceCents: tier.priceCents,
            capacity: Math.max(1, tier.capacity),
            ...(tier.status ? { status: tier.status } : {}),
          })),
        },
      );
      if (updated) return true;
    }

    const masterKek = resolveEventQrMasterKek(env);
    const qrPrivateKeyEnc = await encryptEventQrPrivateKey({
      masterKek,
      organizationId: input.organizationId,
      eventId: input.eventId,
      pkcs8PrivateKeyBytes: input.qrPrivateKeyPkcs8Bytes,
    });

    const venueId = generateUuidV7();
    await createVenuePg(
      db,
      { userId: input.userId, orgId: input.organizationId },
      {
        id: venueId,
        name: input.venueName,
        citySlug: input.city.toLowerCase(),
        cityLabel: input.city,
        addressLine: input.venueName,
      },
    );

    const parsedStart = Date.parse(input.startsAtIso);
    const startsAt = new Date(Number.isFinite(parsedStart) ? parsedStart : Date.now() + 86_400_000);
    const endsAt = new Date(startsAt.getTime() + 4 * 60 * 60 * 1_000);
    await createEventWithCatalogPg(
      db,
      { userId: input.userId, orgId: input.organizationId },
      {
        eventId: input.eventId,
        venueId,
        slug: input.slug,
        title: input.title,
        subtitle: input.subtitle ?? null,
        categorySlug: toPgCategorySlug(input.category),
        citySlug: input.city.toLowerCase(),
        startsAt,
        endsAt,
        status: pgStatus === "published" ? "published" : "draft",
        qrPublicKeyB64: input.qrPublicKeyB64,
        qrPrivateKeyEnc,
        auditLogId: generateUuidV7(),
        ticketTypes: input.tiers.map((tier) => ({
          id: tier.id,
          kind: tier.kind,
          name: tier.name,
          releases: [
            {
              id: tier.id,
              name: tier.name,
              priceCents: tier.priceCents,
              capacity: Math.max(1, tier.capacity),
            },
          ],
        })),
      },
    );
    return true;
  });
  return res === true;
}

export async function persistRpLinkToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly userId: string;
    readonly organizationId: string;
    readonly id: string;
    readonly eventId?: string | null;
    readonly code: string;
    readonly displayName: string;
    readonly commissionBps: number;
  },
): Promise<boolean> {
  if (!input.eventId) return false;
  const eventId = input.eventId;
  const res = await withPgWrite(env, injected, async (db) => {
    await createRpLinkPg(
      db,
      { userId: input.userId, orgId: input.organizationId },
      {
        id: input.id,
        eventId,
        code: input.code,
        displayName: input.displayName,
        commissionBps: input.commissionBps,
        commissionFixedCents: 0n,
      },
    );
    return true;
  });
  return res === true;
}

export async function resolvePublicRpCodeFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  code: string,
) {
  return withPgRead(env, injected, (db) => getActiveRpLinkByCodePg(db, code));
}

export async function resolvePublicOrgBySlugFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  slug: string,
) {
  return withPgRead(env, injected, (db) => getOrganizationBySlugPg(db, slug));
}

export async function persistCheckoutOrderToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly id: string;
    readonly orderCode: string;
    readonly eventId: string;
    readonly organizationId: string;
    readonly buyerUserId?: string | null;
    readonly buyerName: string;
    readonly buyerEmail: string;
    readonly buyerPhoneE164?: string | null;
    readonly holdToken?: string | null;
    readonly status: "pending" | "awaiting_spei";
    readonly gateway: "stripe_connect" | "mercadopago" | "free";
    readonly paymentMethod: "card" | "apple_pay" | "google_pay" | "spei" | "mp_wallet" | "free";
    readonly gatewayIntentId?: string | null;
    readonly ticketSubtotalCents: bigint;
    readonly discountCents: bigint;
    readonly platformFeeCents: bigint;
    readonly platformVatCents: bigint;
    readonly gatewayFeeCents: bigint;
    readonly gatewayVatCents: bigint;
    readonly buyerTotalCents: bigint;
    readonly organizerNetCents: bigint;
    readonly expiresAtIso?: string | null;
    readonly items: readonly {
      readonly ticketTypeId: string;
      readonly ticketReleaseId: string;
      readonly quantity: number;
      readonly unitPriceCents: bigint;
    }[];
  },
): Promise<{
  readonly persisted: boolean;
  readonly buyerUserId: string | null;
  readonly orderItemIdsByReleaseId: ReadonlyMap<string, string>;
}> {
  const result = await withPgWrite(env, injected, async (db) => {
    let resolvedBuyerUserId = input.buyerUserId ?? null;
    if (!resolvedBuyerUserId) {
      const shadow = await upsertUserAccountPg(db, {
        id: generateUuidV7(),
        email: input.buyerEmail,
        fullName: input.buyerName,
        emailVerified: false,
        isShadowGuest: true,
        phoneE164: input.buyerPhoneE164 ?? null,
      });
      resolvedBuyerUserId = shadow.id;
    }

    const orderItemIdsByReleaseId = new Map<string, string>();
    const dbItems = input.items.map((item) => {
      const itemId = generateUuidV7();
      orderItemIdsByReleaseId.set(item.ticketReleaseId, itemId);
      return {
        id: itemId,
        ticketTypeId: item.ticketTypeId,
        ticketReleaseId: item.ticketReleaseId,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        lineSubtotalCents: item.unitPriceCents * BigInt(item.quantity),
        lineFeeCents: 0n,
      };
    });

    await createPendingOrderWithItemsPg(
      db,
      { userId: resolvedBuyerUserId },
      {
        id: input.id,
        orderCode: input.orderCode,
        eventId: input.eventId,
        organizationId: input.organizationId,
        buyerUserId: resolvedBuyerUserId,
        buyerName: input.buyerName,
        buyerEmail: input.buyerEmail,
        buyerPhoneE164: input.buyerPhoneE164 ?? null,
        holdToken: input.holdToken ?? null,
        status: input.status,
        gateway: input.gateway,
        paymentMethod: input.paymentMethod,
        gatewayIntentId: input.gatewayIntentId ?? null,
        ticketSubtotalCents: input.ticketSubtotalCents,
        discountCents: input.discountCents,
        platformFeeCents: input.platformFeeCents,
        platformVatCents: input.platformVatCents,
        gatewayFeeCents: input.gatewayFeeCents,
        gatewayVatCents: input.gatewayVatCents,
        buyerTotalCents: input.buyerTotalCents,
        organizerNetCents: input.organizerNetCents,
        analyticsEventId: generateUuidV7(),
        expiresAt: input.expiresAtIso ? new Date(input.expiresAtIso) : null,
        items: dbItems,
      },
    );

    return {
      persisted: true,
      buyerUserId: resolvedBuyerUserId,
      orderItemIdsByReleaseId,
    };
  });

  return (
    result ?? {
      persisted: false,
      buyerUserId: input.buyerUserId ?? null,
      orderItemIdsByReleaseId: new Map(),
    }
  );
}

export async function persistWebhookClaimAndSettleToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly provider: "stripe" | "mercadopago";
    readonly externalEventId: string;
    readonly eventType: string;
    readonly orderId: string;
    readonly gatewayIntentId: string;
    readonly paidAtIso: string;
  },
): Promise<{ readonly persisted: boolean; readonly newlyClaimed: boolean; readonly settled: boolean }> {
  const res = await withPgWrite(env, injected, async (db) => {
    const outcome = await claimAndSettleOrderWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: input.provider,
      externalEventId: input.externalEventId,
      eventType: input.eventType,
      orderId: input.orderId,
      gatewayIntentId: input.gatewayIntentId,
      paidAtIso: input.paidAtIso,
    });
    return {
      persisted: true,
      newlyClaimed: outcome.newlyClaimed,
      settled: outcome.settled,
    };
  });
  return res ?? { persisted: false, newlyClaimed: false, settled: false };
}

export async function persistFreeOrderSettlementToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  orderId: string,
  paidAtIso: string,
): Promise<{ readonly persisted: boolean; readonly settled: boolean }> {
  const res = await withPgWrite(env, injected, async (db) => {
    const settled = await settleFreeOrderPg(db, orderId, paidAtIso);
    return { persisted: true, settled };
  });
  return res ?? { persisted: false, settled: false };
}

export async function readPaidOrderItemsFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  orderId: string,
): Promise<
  | readonly {
      readonly orderItemId: string;
      readonly ticketTypeId: string;
      readonly ticketReleaseId: string;
      readonly inventoryUnitId: string | null;
      readonly quantity: number;
    }[]
  | null
> {
  return withPgWrite(env, injected, (db) => getPaidOrderItemsForFulfillmentPg(db, orderId));
}

export async function persistIssuedTicketForPaidOrderToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly id: string;
    readonly orderId: string;
    readonly orderItemId: string;
    readonly eventId: string;
    readonly organizationId: string;
    readonly ticketTypeId: string;
    readonly ownerUserId: string;
    readonly inventoryUnitId?: string | null;
    readonly serialCode: string;
    readonly holderName: string;
    readonly qrKeyVersion: number;
    readonly qrNonce: Uint8Array;
    readonly qrSignature: Uint8Array;
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, (db) => issueTicketForPaidOrderPg(db, input));
  return res === true;
}

export async function persistWebhookRevocationToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly provider: "stripe" | "mercadopago";
    readonly externalEventId: string;
    readonly eventType: string;
    readonly orderId: string;
    readonly targetStatus: "disputed" | "refunded";
    readonly occurredAtIso: string;
  },
): Promise<{
  readonly persisted: boolean;
  readonly newlyClaimed: boolean;
  readonly orderUpdated: boolean;
  readonly revokedTicketsCount: number;
}> {
  const res = await withPgWrite(env, injected, async (db) => {
    const outcome = await revokeOrderTicketsFromWebhookPg(db, {
      webhookId: generateUuidV7(),
      provider: input.provider,
      externalEventId: input.externalEventId,
      eventType: input.eventType,
      orderId: input.orderId,
      targetStatus: input.targetStatus,
      occurredAtIso: input.occurredAtIso,
    });
    return {
      persisted: true,
      newlyClaimed: outcome.newlyClaimed,
      orderUpdated: outcome.orderUpdated,
      revokedTicketsCount: outcome.revokedTicketsCount,
    };
  });
  return (
    res ?? {
      persisted: false,
      newlyClaimed: false,
      orderUpdated: false,
      revokedTicketsCount: 0,
    }
  );
}

export async function persistBoxOfficeOrderToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly actorUserId: string;
    readonly organizationId: string;
    readonly orderId: string;
    readonly orderCode: string;
    readonly eventId: string;
    readonly buyerDisplayName: string;
    readonly paymentMethod: "cash" | "tap_to_pay";
    readonly totalCents: bigint;
    readonly issuedAtIso: string;
    readonly tickets: readonly {
      readonly ticketId: string;
      readonly tierId: string;
      readonly holderName: string;
      readonly keyVersion: number;
      readonly qrPayload: string;
      readonly unitPriceCents: bigint;
    }[];
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, async (db) => {
    const walkupEmail = `walkup-${input.orderId}@boxoffice.invalid`;
    const shadow = await upsertUserAccountPg(db, {
      id: generateUuidV7(),
      email: walkupEmail,
      fullName: input.buyerDisplayName,
      emailVerified: false,
      isShadowGuest: true,
    });

    const grouped = new Map<string, { quantity: number; unitPriceCents: bigint; orderItemId: string }>();
    for (const t of input.tickets) {
      const existing = grouped.get(t.tierId);
      if (existing) {
        existing.quantity += 1;
      } else {
        grouped.set(t.tierId, {
          quantity: 1,
          unitPriceCents: t.unitPriceCents,
          orderItemId: generateUuidV7(),
        });
      }
    }

    const dbItems = [...grouped.entries()].map(([tierId, entry]) => ({
      id: entry.orderItemId,
      ticketTypeId: tierId,
      ticketReleaseId: tierId,
      quantity: entry.quantity,
      unitPriceCents: entry.unitPriceCents,
      lineSubtotalCents: entry.unitPriceCents * BigInt(entry.quantity),
    }));

    const dbTickets = input.tickets.map((t, idx) => {
      const parsed = parseTicketQrPayload(t.qrPayload);
      if (!parsed) {
        throw new Error(`Invalid Ed25519 QR payload for box office ticket ${t.ticketId}`);
      }
      const nonceBytes = decodeBase64UrlStrict(parsed.nonceB64Url);
      if (!nonceBytes || nonceBytes.byteLength !== 8) {
        throw new Error(`Invalid Ed25519 QR nonce for box office ticket ${t.ticketId}`);
      }
      const entry = grouped.get(t.tierId)!;
      return {
        id: t.ticketId,
        orderItemId: entry.orderItemId,
        ticketTypeId: t.tierId,
        serialCode: `${input.orderCode}-${String(idx + 1).padStart(2, "0")}`,
        holderName: t.holderName,
        qrKeyVersion: t.keyVersion,
        qrNonce: nonceBytes,
        qrSignature: parsed.signatureBytes,
      };
    });

    await createPaidBoxOfficeOrderPg(
      db,
      { userId: input.actorUserId, orgId: input.organizationId },
      {
        orderId: input.orderId,
        orderCode: input.orderCode,
        eventId: input.eventId,
        walkupBuyerUserId: shadow.id,
        buyerName: input.buyerDisplayName,
        buyerEmail: walkupEmail,
        paymentMethod: input.paymentMethod === "cash" ? "cash" : "card",
        totalCents: input.totalCents,
        analyticsEventId: generateUuidV7(),
        issuedAt: new Date(input.issuedAtIso),
        items: dbItems,
        tickets: dbTickets,
      },
    );
    return true;
  });
  return res === true;
}

export async function persistBoxOfficeVoidToPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  input: {
    readonly actorUserId: string;
    readonly organizationId: string;
    readonly orderId: string;
    readonly voidedAtIso: string;
  },
): Promise<boolean> {
  const res = await withPgWrite(env, injected, async (db) => {
    await voidBoxOfficeOrderPg(
      db,
      { userId: input.actorUserId, orgId: input.organizationId },
      { orderId: input.orderId, voidedAt: new Date(input.voidedAtIso) },
    );
    return true;
  });
  return res === true;
}
