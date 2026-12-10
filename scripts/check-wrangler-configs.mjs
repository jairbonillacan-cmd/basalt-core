import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_VAR_PATTERN = /(SECRET|TOKEN|PRIVATE_KEY|PASSWORD|API_KEY|KEK|ACCESS_KEY)/i;

/**
 * Elimina comentarios // y /* *\/ y comas finales de JSONC preservando strings.
 */
export function parseJsonc(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

/**
 * Audita un objeto wrangler.jsonc contra los invariantes de ADR-010 y ADR-011.
 */
export function validateWranglerConfig(cfg, fileLabel) {
  const errors = [];
  if (!cfg || typeof cfg !== "object") {
    return [`${fileLabel}: configuración vacía o inválida`];
  }

  if (typeof cfg.compatibility_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cfg.compatibility_date)) {
    errors.push(`${fileLabel}: falta compatibility_date válido (YYYY-MM-DD).`);
  }

  const flags = Array.isArray(cfg.compatibility_flags) ? cfg.compatibility_flags : [];
  if (!flags.includes("nodejs_compat")) {
    errors.push(`${fileLabel}: compatibility_flags debe incluir "nodejs_compat".`);
  }

  if (cfg.observability?.enabled !== true) {
    errors.push(`${fileLabel}: observability.enabled debe ser true (ADR-010).`);
  }
  if (cfg.observability?.traces?.enabled !== true) {
    errors.push(`${fileLabel}: observability.traces.enabled debe ser true (ADR-010).`);
  }

  const checkVars = (varsObj, scopeLabel) => {
    if (!varsObj || typeof varsObj !== "object") return;
    for (const [key, value] of Object.entries(varsObj)) {
      if (!key.startsWith("PUBLIC_") && SECRET_VAR_PATTERN.test(key)) {
        errors.push(`${fileLabel}: posible secreto "${key}" en ${scopeLabel}. Usa Secrets Store o wrangler secret put.`);
      }
      if (typeof value === "string" && /^(sk_live_|rk_live_|whsec_|APP_USR-)/.test(value)) {
        errors.push(`${fileLabel}: valor con prefijo de credencial real detectado en ${scopeLabel}.${key}.`);
      }
    }
  };
  checkVars(cfg.vars, "vars");
  if (cfg.env && typeof cfg.env === "object") {
    for (const [envName, envCfg] of Object.entries(cfg.env)) {
      checkVars(envCfg?.vars, `env.${envName}.vars`);
    }
  }

  // Si define Durable Objects propios (no solo bindings externos), exigir new_sqlite_classes
  const hasMigrations = Array.isArray(cfg.migrations) && cfg.migrations.length > 0;
  if (hasMigrations) {
    for (const mig of cfg.migrations) {
      if (Array.isArray(mig.new_classes) && mig.new_classes.length > 0) {
        errors.push(`${fileLabel}: usa new_sqlite_classes en lugar de new_classes (legacy) para Durable Objects (ADR-004).`);
      }
    }
  }

  // Prohibir Hyperdrive en apps/realtime-engine (DOs jamás tocan Postgres directo)
  if (fileLabel.replace(/\\/g, "/").includes("apps/realtime-engine/") && Array.isArray(cfg.hyperdrive) && cfg.hyperdrive.length > 0) {
    errors.push(`${fileLabel}: apps/realtime-engine NO puede declarar bindings hyperdrive (ADR-003/ADR-004).`);
  }

  return errors;
}

export function runWranglerAudit(rootDir = process.cwd()) {
  const appsDir = path.join(rootDir, "apps");
  const checked = [];
  const errors = [];

  if (fs.existsSync(appsDir)) {
    for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const appPath = path.join(appsDir, entry.name);
      const tomlPath = path.join(appPath, "wrangler.toml");
      if (fs.existsSync(tomlPath)) {
        errors.push(`apps/${entry.name}/wrangler.toml: usa wrangler.jsonc (estándar oficial ADR-002/ADR-010).`);
      }
      const jsoncPath = path.join(appPath, "wrangler.jsonc");
      if (fs.existsSync(jsoncPath)) {
        const rel = `apps/${entry.name}/wrangler.jsonc`;
        checked.push(rel);
        try {
          const cfg = parseJsonc(fs.readFileSync(jsoncPath, "utf8"));
          errors.push(...validateWranglerConfig(cfg, rel));
        } catch (err) {
          errors.push(`${rel}: error al parsear JSONC (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
  }

  return { checked, errors };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { checked, errors } = runWranglerAudit();
  if (errors.length > 0) {
    for (const err of errors) console.error("FAIL:", err);
    process.exit(1);
  }
  console.log(`check:wrangler PASS (${checked.length} wrangler.jsonc auditados).`);
}
