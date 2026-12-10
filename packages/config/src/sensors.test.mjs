import path from "node:path";
import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import eventosPlugin from "../eslint-plugin-eventos.mjs";
import { parseJsonc, validateWranglerConfig } from "../../../scripts/check-wrangler-configs.mjs";
import { validateCssContent } from "../../../scripts/check-css-and-brand.mjs";
import { scanSecretsInText } from "../../../scripts/check-secrets.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function lintRuleIds(code, relPath, ruleName) {
  const linter = new Linter({ configType: "flat", cwd: REPO_ROOT });
  const msgs = linter.verify(
    code,
    [
      {
        files: ["**/*.ts", "**/*.tsx"],
        languageOptions: { parser: tseslint.parser },
        plugins: { eventos: eventosPlugin },
        rules: { [`eventos/${ruleName}`]: "error" },
      },
    ],
    { filename: path.join(REPO_ROOT, relPath) },
  );
  return msgs.map((m) => m.ruleId);
}

describe("@eventos/config mechanical harness sensors (ADR-011 / ADR-012)", () => {
  it("blocks Math.random() in critical packages/apps and allows crypto.getRandomValues()", () => {
    expect(
      lintRuleIds(
        "export const n = Math.random();",
        "packages/ticketing-domain/src/ids.ts",
        "no-math-random-in-critical",
      ),
    ).toEqual(["eventos/no-math-random-in-critical"]);

    expect(
      lintRuleIds(
        "export const b = crypto.getRandomValues(new Uint8Array(8));",
        "packages/ticketing-domain/src/ids.ts",
        "no-math-random-in-critical",
      ),
    ).toEqual([]);
  });

  it("blocks float literals and parseFloat inside money.ts", () => {
    expect(
      lintRuleIds(
        "export const fee = 0.05;",
        "packages/ticketing-domain/src/money.ts",
        "no-float-money-ops",
      ),
    ).toEqual(["eventos/no-float-money-ops"]);

    expect(
      lintRuleIds(
        "export const n = parseFloat('12.50');",
        "packages/ticketing-domain/src/money.ts",
        "no-float-money-ops",
      ),
    ).toEqual(["eventos/no-float-money-ops"]);

    expect(
      lintRuleIds(
        "export const bps = 500n;",
        "packages/ticketing-domain/src/money.ts",
        "no-float-money-ops",
      ),
    ).toEqual([]);
  });

  it("blocks blockConcurrencyWhile outside constructor in *.do.ts", () => {
    expect(
      lintRuleIds(
        "class InvDO { async createHold() { return this.ctx.blockConcurrencyWhile(async () => {}); } }",
        "apps/realtime-engine/src/inventory.do.ts",
        "no-do-block-concurrency-outside-ctor",
      ),
    ).toEqual(["eventos/no-do-block-concurrency-outside-ctor"]);

    expect(
      lintRuleIds(
        "class InvDO { constructor() { this.ctx.blockConcurrencyWhile(async () => {}); } }",
        "apps/realtime-engine/src/inventory.do.ts",
        "no-do-block-concurrency-outside-ctor",
      ),
    ).toEqual([]);
  });

  it("blocks prepare: false and volatile SQL in HYPERDRIVE_READ", () => {
    expect(
      lintRuleIds(
        "const sql = postgres(url, { prepare: false });",
        "apps/api-core/src/db.ts",
        "no-hyperdrive-prepare-false",
      ),
    ).toEqual(["eventos/no-hyperdrive-prepare-false"]);

    expect(
      lintRuleIds(
        "const db = env.HYPERDRIVE_READ; const q = `SELECT * FROM events WHERE starts_at > NOW()`;",
        "apps/api-core/src/catalog.ts",
        "no-volatile-sql-in-hyperdrive-read",
      ),
    ).toEqual(["eventos/no-volatile-sql-in-hyperdrive-read"]);

    expect(
      lintRuleIds(
        "const db = env.HYPERDRIVE_READ; const q = `SELECT * FROM events WHERE starts_at > $1`;",
        "apps/api-core/src/catalog.ts",
        "no-volatile-sql-in-hyperdrive-read",
      ),
    ).toEqual([]);
  });

  it("blocks hand-written Env interface and console.log in apps/*", () => {
    expect(
      lintRuleIds(
        "export interface Env { DB: unknown }",
        "apps/api-core/src/index.ts",
        "no-manual-env-interface",
      ),
    ).toEqual(["eventos/no-manual-env-interface"]);

    expect(
      lintRuleIds(
        "console.log('hi');",
        "apps/api-core/src/index.ts",
        "no-unstructured-console",
      ),
    ).toEqual(["eventos/no-unstructured-console"]);
  });

  it("blocks #837dff, .corner-cut, and monolithic devand-ui/framer-motion imports (ADR-012)", () => {
    expect(
      lintRuleIds(
        "export const c = '#837dff';",
        "packages/ui/src/components/Bad.tsx",
        "no-brand-or-motion-violations",
      ),
    ).toEqual(["eventos/no-brand-or-motion-violations"]);

    expect(
      lintRuleIds(
        "export const cls = 'corner-cut';",
        "apps/web-storefront/src/Page.tsx",
        "no-brand-or-motion-violations",
      ),
    ).toEqual(["eventos/no-brand-or-motion-violations"]);

    expect(
      lintRuleIds(
        "import { motion } from 'framer-motion';",
        "packages/ui/src/components/Bad.tsx",
        "no-brand-or-motion-violations",
      ),
    ).toEqual(["eventos/no-brand-or-motion-violations"]);
  });

  it("validates wrangler.jsonc invariants (nodejs_compat, traces, no secrets, no hyperdrive in DO)", () => {
    const good = parseJsonc(`{
      // Comentario JSONC válido
      "compatibility_date": "2026-12-09",
      "compatibility_flags": ["nodejs_compat"],
      "observability": { "enabled": true, "traces": { "enabled": true } },
      "vars": { "PUBLIC_APP_URL": "https://eventos.now" },
    }`);
    expect(validateWranglerConfig(good, "apps/web-storefront/wrangler.jsonc")).toHaveLength(0);

    const bad = {
      compatibility_date: "2026-12-09",
      compatibility_flags: [],
      observability: { enabled: true, traces: { enabled: false } },
      vars: { STRIPE_SECRET_KEY: "sk_live_12345678901234567890" },
      hyperdrive: [{ binding: "DB", id: "123" }],
    };
    const errs = validateWranglerConfig(bad, "apps/realtime-engine/wrangler.jsonc");
    expect(errs.length).toBeGreaterThanOrEqual(4);
  });

  it("validates CSS anti-slop rules while allowing backdrop-filter blur", () => {
    expect(validateCssContent(".a { backdrop-filter: blur(24px); filter: blur(9px); }", "ok.css")).toHaveLength(0);
    expect(validateCssContent(".b { transition: all 200ms; transform: scale(0); color: #837dff; filter: blur(16px); }", "bad.css").length).toBe(4);
  });

  it("detects leaked live credentials in scanSecretsInText", () => {
    expect(scanSecretsInText("const k = 'sk_live_abcdefgh1234567890';", "leak.ts")).toHaveLength(1);
    expect(scanSecretsInText("const k = 'pk_test_safe';", "safe.ts")).toHaveLength(0);
  });
});
