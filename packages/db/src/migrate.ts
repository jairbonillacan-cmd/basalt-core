/**
 * Runner determinista de migraciones Drizzle para PostgreSQL 17/18 (TCP `postgres.js` y PGlite).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import { migrate as migratePg } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema/index";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(HERE, "../migrations");

export interface MigrationJournalEntry {
  readonly idx: number;
  readonly tag: string;
}

export interface MigrationRunReport {
  readonly postgresVersion: string;
  readonly migrationsDir: string;
  readonly journalTags: readonly string[];
  readonly durationMs: number;
}

export function readMigrationJournal(migrationsDir: string = MIGRATIONS_DIR): MigrationJournalEntry[] {
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const raw = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  return raw.entries.map((entry) => ({ idx: entry.idx, tag: entry.tag }));
}

/**
 * Ejecuta las migraciones Drizzle canónicas contra un servidor PostgreSQL 17/18 vía `DATABASE_URL`.
 */
export async function runPostgresMigrations(
  databaseUrl: string,
  migrationsDir: string = MIGRATIONS_DIR,
): Promise<MigrationRunReport> {
  const t0 = performance.now();
  const journalTags = readMigrationJournal(migrationsDir).map((e) => e.tag);
  const client = postgres(databaseUrl, { max: 1, fetch_types: false });
  try {
    const db = drizzlePg(client, { schema });
    const verResult = await db.execute(sql`SELECT version() AS v`);
    const firstRow = verResult[0] as { v?: string } | undefined;
    const postgresVersion = firstRow?.v ?? "unknown";
    await migratePg(db, { migrationsFolder: migrationsDir });
    return {
      postgresVersion,
      migrationsDir,
      journalTags,
      durationMs: Math.round(performance.now() - t0),
    };
  } finally {
    await client.end({ timeout: 5 });
  }
}
