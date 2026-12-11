/**
 * Dual Hyperdrive PostgreSQL 17 runtime bridge for `apps/api-core`.
 * - Per-request connection lifecycle (`createWriteDb` / `createReadDb` + guaranteed `close()` in `finally`).
 * - Strictly disables demo data seeding outside `development` / `test`.
 * - Enforces fail-closed persistence posture in `staging` / `production` when `HYPERDRIVE_WRITE` is absent.
 */

import {
  claimAndSettleOrderWebhookPg,
  createReadDb,
  createWriteDb,
  listPublicCatalogEventsPg,
  listTicketsByOwnerPg,
  type AnyEventosPgDb,
  type PgPublicCatalogRow,
} from "@eventos/db";
import { generateUuidV7 } from "@eventos/ticketing-domain";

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

export async function readUserTicketsFromPg(
  env: Env | undefined,
  injected: InjectedPgHandles | undefined,
  userId: string,
): Promise<
  | readonly {
      readonly ticketId: string;
      readonly orderId: string;
      readonly eventId: string;
      readonly eventSlug: string;
      readonly eventTitle: string;
      readonly startsAtIso: string;
      readonly serialCode: string;
      readonly holderName: string;
      readonly tierName: string;
      readonly status: string;
      readonly qrKeyVersion: number;
      readonly createdAtIso: string;
    }[]
  | null
> {
  return withPgWrite(env, injected, (db) => listTicketsByOwnerPg(db, userId));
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
