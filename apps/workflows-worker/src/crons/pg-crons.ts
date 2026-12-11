// Production PostgreSQL 17 Cron Runners for `apps/workflows-worker`:
// - Every 5 min (cron "*/5 * * * *"): Expire overdue `awaiting_spei` orders via `app_private.expire_overdue_spei_orders`.
// - Daily 10:00 UTC (cron "0 10 * * *"): Collect zero-PII 24h reconciliation aggregates via `app_private.collect_reconciliation_metrics`.
// Per-request Hyperdrive lifecycle (`createWriteDb` + `finally { await handle.close(); }`),
// explicit `p_now` timestamps (zero `NOW()`), fail-closed `DB_BINDING_MISSING` outside `development`/`test`.

import {
  collectReconciliationMetricsPg,
  createWriteDb,
  expireOverdueSpeiOrdersPg,
  type AnyEventosPgDb,
  type PgReconciliationMetrics,
} from "@eventos/db";

function isLocalDevOrTest(env: Env): boolean {
  const name = typeof env.ENVIRONMENT === "string" ? env.ENVIRONMENT.trim() : "production";
  return name === "development" || name === "test";
}

async function withCronPgWrite<T>(
  env: Env,
  injectedDb: AnyEventosPgDb | undefined,
  fn: (db: AnyEventosPgDb) => Promise<T>,
): Promise<T | null> {
  if (injectedDb) {
    return fn(injectedDb);
  }
  const binding = env.HYPERDRIVE_WRITE;
  if (!binding?.connectionString) {
    if (isLocalDevOrTest(env)) {
      return null;
    }
    throw new Error("DB_BINDING_MISSING");
  }
  const handle = createWriteDb(binding, { max: 3, connectTimeoutSeconds: 10 });
  try {
    return await fn(handle.db);
  } finally {
    await handle.close();
  }
}

export interface SpeiExpirationCronResult {
  readonly executed: boolean;
  readonly persistence: "postgresql_17" | "skipped_dev_no_db";
  readonly scheduledTimeIso: string;
  readonly expiredCount: number;
  readonly expiredOrderIds: readonly string[];
}

export async function runSpeiExpirationCron(input: {
  readonly env: Env;
  readonly scheduledTimeIso: string;
  readonly injectedDb?: AnyEventosPgDb | undefined;
}): Promise<SpeiExpirationCronResult> {
  const res = await withCronPgWrite(input.env, input.injectedDb, (db) =>
    expireOverdueSpeiOrdersPg(db, input.scheduledTimeIso),
  );
  if (!res) {
    console.info(
      JSON.stringify({
        service: "eventos-workflows-worker",
        domain: "cron.spei_expiration",
        event: "cron.spei_expiration.skipped_dev_no_db",
        scheduledTimeIso: input.scheduledTimeIso,
        environment: input.env.ENVIRONMENT,
      }),
    );
    return {
      executed: false,
      persistence: "skipped_dev_no_db",
      scheduledTimeIso: input.scheduledTimeIso,
      expiredCount: 0,
      expiredOrderIds: [],
    };
  }

  console.info(
    JSON.stringify({
      service: "eventos-workflows-worker",
      domain: "cron.spei_expiration",
      event: "cron.spei_expiration.executed",
      persistence: "postgresql_17",
      scheduledTimeIso: input.scheduledTimeIso,
      expiredCount: res.expiredCount,
      environment: input.env.ENVIRONMENT,
    }),
  );
  return {
    executed: true,
    persistence: "postgresql_17",
    scheduledTimeIso: input.scheduledTimeIso,
    expiredCount: res.expiredCount,
    expiredOrderIds: res.expiredOrderIds,
  };
}

export interface NightlyReconciliationCronResult {
  readonly executed: boolean;
  readonly persistence: "postgresql_17" | "skipped_dev_no_db";
  readonly scheduledTimeIso: string;
  readonly metrics: PgReconciliationMetrics | null;
}

export async function runNightlyReconciliationCron(input: {
  readonly env: Env;
  readonly scheduledTimeIso: string;
  readonly injectedDb?: AnyEventosPgDb | undefined;
}): Promise<NightlyReconciliationCronResult> {
  const metrics = await withCronPgWrite(input.env, input.injectedDb, (db) =>
    collectReconciliationMetricsPg(db, input.scheduledTimeIso),
  );
  if (!metrics) {
    console.info(
      JSON.stringify({
        service: "eventos-workflows-worker",
        domain: "cron.nightly_reconciliation",
        event: "cron.nightly_reconciliation.skipped_dev_no_db",
        scheduledTimeIso: input.scheduledTimeIso,
        environment: input.env.ENVIRONMENT,
      }),
    );
    return {
      executed: false,
      persistence: "skipped_dev_no_db",
      scheduledTimeIso: input.scheduledTimeIso,
      metrics: null,
    };
  }

  console.info(
    JSON.stringify({
      service: "eventos-workflows-worker",
      domain: "cron.nightly_reconciliation",
      event: "cron.nightly_reconciliation.executed",
      persistence: "postgresql_17",
      scheduledTimeIso: input.scheduledTimeIso,
      windowStartIso: metrics.windowStartIso,
      windowEndIso: metrics.windowEndIso,
      paidOrders24h: metrics.paidOrders24h,
      paidGrossCents24h: metrics.paidGrossCents24h.toString(),
      awaitingSpeiOpen: metrics.awaitingSpeiOpen,
      expiredOrders24h: metrics.expiredOrders24h,
      refundedOrders24h: metrics.refundedOrders24h,
      disputedOrders24h: metrics.disputedOrders24h,
      validTicketsTotal: metrics.validTicketsTotal,
      revokedTicketsTotal: metrics.revokedTicketsTotal,
      webhookEvents24h: metrics.webhookEvents24h,
      environment: input.env.ENVIRONMENT,
    }),
  );
  return {
    executed: true,
    persistence: "postgresql_17",
    scheduledTimeIso: input.scheduledTimeIso,
    metrics,
  };
}
