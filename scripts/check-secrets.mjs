import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "dist-playground", ".turbo", "coverage"]);
const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".jsonc", ".env", ".yml", ".yaml"]);

const SECRET_PATTERNS = [
  { name: "Stripe Live Secret", re: /\bsk_live_[0-9a-zA-Z]{16,}\b/ },
  { name: "Stripe Restricted Live Key", re: /\brk_live_[0-9a-zA-Z]{16,}\b/ },
  { name: "Stripe Webhook Secret", re: /\bwhsec_[0-9a-zA-Z]{24,}\b/ },
  { name: "Mercado Pago Access Token", re: /\bAPP_USR-\d{10,}-[0-9a-fA-F-]{16,}\b/ },
  { name: "AWS Access Key ID", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "PEM Private Key", re: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: "GitHub PAT", re: /\b(?:ghp|gho|github_pat)_[0-9a-zA-Z_]{20,}\b/ },
];

export function scanSecretsInText(text, fileLabel) {
  const findings = [];
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) {
      findings.push(`${fileLabel}: posible secreto detectado (${name}).`);
    }
  }
  return findings;
}

export function runSecretScan(rootDir = process.cwd()) {
  const findings = [];
  let scannedFiles = 0;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = path.extname(entry.name);
      if (!SCAN_EXTS.has(ext) && !entry.name.startsWith(".env")) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (rel === "scripts/check-secrets.mjs" || rel.endsWith(".test.mjs")) continue;
      scannedFiles += 1;
      const content = fs.readFileSync(full, "utf8");
      findings.push(...scanSecretsInText(content, rel));
    }
  }

  walk(rootDir);

  // Si gitleaks está instalado (ej. GitHub Actions CI), ejecutar también gitleaks
  const gl = spawnSync("gitleaks", ["detect", "--no-git", "--source", rootDir, "--redact"], {
    encoding: "utf8",
  });
  let gitleaksRan = false;
  if (!gl.error) {
    gitleaksRan = true;
    if (gl.status !== 0) {
      findings.push(`gitleaks detect falló (exit ${gl.status}): ${(gl.stderr || gl.stdout).slice(0, 400)}`);
    }
  }

  return { scannedFiles, gitleaksRan, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { scannedFiles, gitleaksRan, findings } = runSecretScan();
  if (findings.length > 0) {
    for (const f of findings) console.error("FAIL:", f);
    process.exit(1);
  }
  console.log(
    `check:secrets PASS (${scannedFiles} archivos escaneados, 0 secretos${gitleaksRan ? " + gitleaks OK" : " [local scanner; gitleaks activo en CI]"}).`,
  );
}
