#!/usr/bin/env node
/**
 * Turnkey helper to upload Cloudflare Workers secrets for `--env staging`
 * via stdin (never passing secret values on the command line or committing them to git).
 *
 * Usage:
 *   node scripts/set-staging-secrets.mjs --check               # audit which env vars are set
 *   node scripts/set-staging-secrets.mjs --dry-run             # validate without calling wrangler
 *   node scripts/set-staging-secrets.mjs --env-file .env.staging.local
 */

import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const WORKER_SECRETS = [
  {
    pkg: "@eventos/api-core",
    secrets: [
      { key: "BETTER_AUTH_SECRET", required: true, hint: "32+ bytes hex/base64 CSPRNG" },
      { key: "TURNSTILE_SECRET", required: true, hint: "Cloudflare Turnstile staging secret key" },
      { key: "ED25519_SIGNING_PRIVATE_KEY_B64URL", required: true, hint: "PKCS#8 Ed25519 private key (base64url)" },
      { key: "ED25519_SIGNING_PUBLIC_KEY_B64URL", required: false, hint: "SPKI Ed25519 public key (derived if omitted)" },
      { key: "ED25519_MASTER_KEK", required: true, hint: "32-byte AES-256-GCM master KEK (base64)" },
      { key: "OAUTH_TOKEN_ENCRYPTION_KEY", required: true, hint: "32-byte AES-256-GCM KEK for Mercado Pago OAuth tokens (base64)" },
      { key: "STRIPE_SECRET_KEY", required: true, hint: "sk_test_... (Stripe Connect Express Test)" },
      { key: "STRIPE_WEBHOOK_SECRET", required: true, hint: "whsec_... (Stripe staging webhook endpoint)" },
      { key: "MP_CLIENT_ID", required: false, hint: "Mercado Pago MX staging app client_id" },
      { key: "MP_CLIENT_SECRET", required: false, hint: "Mercado Pago MX staging app client_secret" },
      { key: "MP_WEBHOOK_SECRET", required: false, hint: "Mercado Pago staging webhook HMAC secret" },
      { key: "GOOGLE_CLIENT_ID", required: false, hint: "Google OAuth 2.0 Web Client ID (staging)" },
      { key: "GOOGLE_CLIENT_SECRET", required: false, hint: "Google OAuth 2.0 Web Client Secret (staging)" },
      { key: "APPLE_CLIENT_ID", required: false, hint: "Apple Sign-In Service ID (staging)" },
      { key: "APPLE_TEAM_ID", required: false, hint: "Apple Developer Team ID" },
      { key: "APPLE_KEY_ID", required: false, hint: "Apple Sign-In Key ID" },
      { key: "APPLE_PRIVATE_KEY_P8", required: false, hint: "Apple Sign-In P8 ES256 private key" },
      { key: "RESEND_API_KEY", required: false, hint: "Resend API key (failover when CF Email unavailable)" },
      { key: "MEILISEARCH_HOST", required: false, hint: "Optional Meilisearch staging endpoint" },
      { key: "MEILISEARCH_API_KEY", required: false, hint: "Optional Meilisearch staging key" },
    ],
  },
  {
    pkg: "@eventos/workflows-worker",
    secrets: [
      { key: "ED25519_MASTER_KEK", required: true, hint: "Same 32-byte AES-256-GCM KEK as api-core" },
      { key: "STRIPE_SECRET_KEY", required: true, hint: "sk_test_... (Stripe refund/closeout workflows)" },
      { key: "RESEND_API_KEY", required: false, hint: "Resend failover for order fulfillment emails" },
      { key: "WHATSAPP_API_TOKEN", required: false, hint: "Meta WhatsApp Cloud API utility token (staging)" },
      { key: "WHATSAPP_PHONE_NUMBER_ID", required: false, hint: "Meta WhatsApp Business Phone Number ID" },
      { key: "META_CAPI_DEFAULT_TOKEN", required: false, hint: "Optional Meta CAPI test token" },
      { key: "MEILISEARCH_HOST", required: false, hint: "Optional Meilisearch staging endpoint" },
      { key: "MEILISEARCH_API_KEY", required: false, hint: "Optional Meilisearch staging key" },
    ],
  },
];

function parseDotEnv(content) {
  const out = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function parseArgs(argv) {
  const opts = { check: false, dryRun: false, envFile: null, envName: "staging" };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--env-file" && argv[i + 1]) {
      opts.envFile = argv[i + 1];
      i += 1;
    } else if (arg === "--env" && argv[i + 1]) {
      opts.envName = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv);
  const envValues = { ...process.env };
  if (opts.envFile) {
    const abs = path.resolve(process.cwd(), opts.envFile);
    if (!fs.existsSync(abs)) {
      console.error(`ERROR: env file not found: ${abs}`);
      process.exitCode = 1;
      return;
    }
    Object.assign(envValues, parseDotEnv(fs.readFileSync(abs, "utf8")));
  }

  let presentCount = 0;
  let missingRequired = 0;
  let uploadedCount = 0;

  for (const worker of WORKER_SECRETS) {
    console.log(`\n=== ${worker.pkg} (--env ${opts.envName}) ===`);
    for (const item of worker.secrets) {
      const value = typeof envValues[item.key] === "string" ? envValues[item.key].trim() : "";
      if (!value) {
        const tag = item.required ? "MISSING_REQUIRED" : "OPTIONAL_UNSET";
        if (item.required) missingRequired += 1;
        console.log(`  [${tag}] ${item.key} — ${item.hint}`);
        continue;
      }
      presentCount += 1;
      if (opts.check || opts.dryRun) {
        console.log(`  [READY] ${item.key} (len=${value.length}, value redacted)`);
        continue;
      }
      const res = spawnSync(
        process.platform === "win32" ? "pnpm.cmd" : "pnpm",
        ["--filter", worker.pkg, "exec", "wrangler", "secret", "put", item.key, "--env", opts.envName],
        {
          input: `${value}\n`,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      if (res.status !== 0) {
        console.error(`  [FAIL] ${item.key}: ${(res.stderr || res.stdout || "").trim().slice(0, 300)}`);
        process.exitCode = 1;
        return;
      }
      uploadedCount += 1;
      console.log(`  [UPLOADED] ${item.key}`);
    }
  }

  console.log(
    `\nSummary: present=${presentCount}, missingRequired=${missingRequired}, uploaded=${uploadedCount} (mode=${opts.check ? "check" : opts.dryRun ? "dry-run" : "apply"}).`,
  );
  if (!opts.check && !opts.dryRun && missingRequired > 0) {
    console.warn("WARNING: Some required staging secrets are still unset. Workers will fail-closed for those features.");
  }
}

main();
