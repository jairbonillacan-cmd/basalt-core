/**
 * Clientes PostgreSQL Dual Hyperdrive (ADR-003) y wrapper transaccional RLS (`set_config` local).
 * Reglas inmutables:
 * - `postgres.js` siempre con `prepare: true` (default) y `fetch_types: false`.
 * - Cero `NOW()`/`CURRENT_TIMESTAMP` en `HYPERDRIVE_READ`: usar `roundToMinuteIso()`.
 * - Todo contexto RLS usa `set_config(..., true)` (equivalente parametrizado a `SET LOCAL`).
 */

import { isValidUuid } from "@eventos/ticketing-domain";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema/index";

export type EventosDbSchema = typeof schema;
export type EventosPostgresDb = PostgresJsDatabase<EventosDbSchema>;
export type AnyEventosPgDb = PgDatabase<PgQueryResultHKT, EventosDbSchema>;

export interface HyperdriveBindingLike {
  readonly connectionString: string;
}

export interface DbClientOptions {
  readonly max?: number;
  readonly connectTimeoutSeconds?: number;
}

export interface DbConnectionHandle {
  readonly db: EventosPostgresDb;
  readonly client: Sql;
  readonly mode: "read" | "write";
  close: () => Promise<void>;
}

/**
 * Construye opciones canónicas para `postgres.js` sobre Cloudflare Hyperdrive.
 * Mantener `prepare: true` (default) es obligatorio para conservar el query caching de Hyperdrive.
 */
export function buildHyperdrivePostgresOptions(options: DbClientOptions = {}): {
  readonly max: number;
  readonly fetch_types: false;
  readonly connect_timeout: number;
  readonly idle_timeout: number;
  readonly prepare: true;
} {
  const max = options.max ?? 5;
  if (!Number.isSafeInteger(max) || max < 1 || max > 20) {
    throw new RangeError(`Pool max inválido para Hyperdrive Worker (rango [1..20]): ${max}`);
  }
  const connectTimeout = options.connectTimeoutSeconds ?? 10;
  if (!Number.isSafeInteger(connectTimeout) || connectTimeout < 1 || connectTimeout > 60) {
    throw new RangeError(`connectTimeoutSeconds inválido (rango [1..60]): ${connectTimeout}`);
  }
  return {
    max,
    fetch_types: false,
    connect_timeout: connectTimeout,
    idle_timeout: 5,
    prepare: true,
  };
}

function createScopedDb(
  connectionString: string,
  mode: "read" | "write",
  options?: DbClientOptions,
): DbConnectionHandle {
  if (!connectionString || !connectionString.trim()) {
    throw new RangeError(`connectionString vacío para cliente DB (${mode}).`);
  }
  const pgOpts = buildHyperdrivePostgresOptions(options);
  const client = postgres(connectionString, pgOpts);
  const db = drizzle(client, { schema });
  return {
    db,
    client,
    mode,
    close: async () => {
      await client.end({ timeout: 5 });
    },
  };
}

/**
 * Cliente de lectura pública cacheable vía `HYPERDRIVE_READ` (`max_age: 60, swr: 300`).
 * Jamás usar `NOW()` ni `CURRENT_TIMESTAMP` en sus consultas: pasar `roundToMinuteIso()`.
 */
export function createReadDb(
  bindingOrUrl: HyperdriveBindingLike | string,
  options?: DbClientOptions,
): DbConnectionHandle {
  const conn = typeof bindingOrUrl === "string" ? bindingOrUrl : bindingOrUrl.connectionString;
  return createScopedDb(conn, "read", options);
}

/**
 * Cliente transaccional sin caché vía `HYPERDRIVE_WRITE` (`caching.disabled = true`).
 * Obligatorio para checkout, webhooks, auth, Studio, RLS writes y lecturas read-after-write.
 */
export function createWriteDb(
  bindingOrUrl: HyperdriveBindingLike | string,
  options?: DbClientOptions,
): DbConnectionHandle {
  const conn = typeof bindingOrUrl === "string" ? bindingOrUrl : bindingOrUrl.connectionString;
  return createScopedDb(conn, "write", options);
}

/**
 * Trunca un timestamp al inicio del minuto UTC (`YYYY-MM-DDTHH:MM:00.000Z`)
 * para parametrizar consultas cacheables sobre `HYPERDRIVE_READ` sin `NOW()`.
 */
export function roundToMinuteIso(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError(`Timestamp inválido para roundToMinuteIso: ${nowMs}`);
  }
  const floored = Math.floor(nowMs / 60_000) * 60_000;
  return new Date(floored).toISOString();
}

export interface RlsSessionContext {
  /** UUID del usuario autenticado; omitir o null para lectura pública anónima. */
  readonly userId?: string | null;
  /** UUID de la organización activa en Studio; acota `is_org_member` a una sola org. */
  readonly orgId?: string | null;
  /** Si es true (default), ejecuta `SET LOCAL ROLE app_runtime_role` dentro de la transacción. */
  readonly assumeRuntimeRole?: boolean;
}

export function validateRlsContext(ctx: RlsSessionContext): {
  readonly userId: string;
  readonly orgId: string;
  readonly assumeRuntimeRole: boolean;
} {
  const userId = ctx.userId ?? "";
  const orgId = ctx.orgId ?? "";
  if (userId !== "" && !isValidUuid(userId)) {
    throw new RangeError(`RLS userId inválido (se esperaba UUID): "${userId}"`);
  }
  if (orgId !== "" && !isValidUuid(orgId)) {
    throw new RangeError(`RLS orgId inválido (se esperaba UUID): "${orgId}"`);
  }
  return {
    userId,
    orgId,
    assumeRuntimeRole: ctx.assumeRuntimeRole ?? true,
  };
}

/**
 * Ejecuta una transacción PostgreSQL bajo contexto RLS estricto compatible con Hyperdrive
 * transaction pooling (`SET LOCAL ROLE app_runtime_role` + `set_config(..., true)` parametrizado).
 */
export async function withRlsContext<TDb extends AnyEventosPgDb, TResult>(
  db: TDb,
  ctx: RlsSessionContext,
  callback: (tx: Parameters<Parameters<TDb["transaction"]>[0]>[0]) => Promise<TResult>,
): Promise<TResult> {
  const safe = validateRlsContext(ctx);
  return db.transaction(async (tx) => {
    if (safe.assumeRuntimeRole) {
      await tx.execute(sql`SET LOCAL ROLE app_runtime_role`);
    }
    await tx.execute(sql`SELECT set_config('app.current_user_id', ${safe.userId}, true)`);
    await tx.execute(sql`SELECT set_config('app.current_org_id', ${safe.orgId}, true)`);
    return callback(tx);
  });
}
