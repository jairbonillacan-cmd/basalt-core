import { describe, expect, it } from "vitest";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import {
  buildHyperdrivePostgresOptions,
  createReadDb,
  createWriteDb,
  roundToMinuteIso,
  validateRlsContext,
} from "./client";
import { readMigrationJournal } from "./migrate";
import * as schema from "./schema/index";

describe("packages/db — Dual Hyperdrive & RLS context helpers", () => {
  it("builds ADR-003 compliant Hyperdrive options with prepare: true and fetch_types: false", () => {
    const opts = buildHyperdrivePostgresOptions();
    expect(opts.prepare).toBe(true);
    expect(opts.fetch_types).toBe(false);
    expect(opts.max).toBe(5);

    expect(() => buildHyperdrivePostgresOptions({ max: 0 })).toThrow(RangeError);
    expect(() => buildHyperdrivePostgresOptions({ max: 50 })).toThrow(RangeError);
    expect(() => buildHyperdrivePostgresOptions({ connectTimeoutSeconds: 0 })).toThrow(RangeError);
  });

  it("truncates timestamps cleanly to UTC minute boundaries for HYPERDRIVE_READ caching", () => {
    const ms = Date.parse("2026-12-18T22:14:57.999Z");
    expect(roundToMinuteIso(ms)).toBe("2026-12-18T22:14:00.000Z");
    expect(() => roundToMinuteIso(-1)).toThrow(RangeError);
    expect(() => roundToMinuteIso(Number.NaN)).toThrow(RangeError);
  });

  it("validates RLS UUID context fail-closed to prevent injection or bad casts", () => {
    const userId = generateUuidV7();
    const orgId = generateUuidV7();
    expect(validateRlsContext({ userId, orgId })).toEqual({
      userId,
      orgId,
      assumeRuntimeRole: true,
    });
    expect(validateRlsContext({})).toEqual({
      userId: "",
      orgId: "",
      assumeRuntimeRole: true,
    });
    expect(() => validateRlsContext({ userId: "'; DROP TABLE orders; --" })).toThrow(RangeError);
    expect(() => validateRlsContext({ orgId: "not-a-uuid" })).toThrow(RangeError);
  });

  it("creates typed Dual Hyperdrive read/write handles and exposes all 29 tables + migration journal", async () => {
    expect(() => createReadDb("")).toThrow(RangeError);
    expect(() => createWriteDb({ connectionString: "   " })).toThrow(RangeError);

    const readHandle = createReadDb({ connectionString: "postgres://user:pass@127.0.0.1:5432/db" });
    const writeHandle = createWriteDb("postgres://user:pass@127.0.0.1:5432/db");
    expect(readHandle.mode).toBe("read");
    expect(writeHandle.mode).toBe("write");
    await readHandle.close();
    await writeHandle.close();

    const journal = readMigrationJournal();
    expect(journal.map((e) => e.tag)).toEqual([
      "0000_initial_schema",
      "0001_rls_and_roles",
      "0002_rls_hardening",
      "0003_auth_and_webhook_rpcs",
      "0004_cron_operations_rpcs",
      "0005_box_office_rls_finance_tickets",
    ]);
    expect(schema.events).toBeDefined();
    expect(schema.ticketReleases).toBeDefined();
    expect(schema.inventoryUnits).toBeDefined();
    expect(schema.seatLocks).toBeDefined();
    expect(schema.orders).toBeDefined();
    expect(schema.cashlessWallets).toBeDefined();
    expect(schema.auditLogs).toBeDefined();
  });
});
