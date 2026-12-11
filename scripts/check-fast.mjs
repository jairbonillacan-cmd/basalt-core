import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { runWranglerAudit } from "./check-wrangler-configs.mjs";
import { runBrandCssAudit } from "./check-css-and-brand.mjs";
import { runSecretScan } from "./check-secrets.mjs";

const started = performance.now();
const isWin = process.platform === "win32";
const isCi = Boolean(process.env.CI);
const cpuCount = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
const binDir = path.resolve("node_modules/.bin");

function runBin(label, binName, args) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const binPath = path.join(binDir, isWin ? `${binName}.cmd` : binName);
    const child = isWin
      ? spawn("cmd.exe", ["/d", "/s", "/c", binPath, ...args], { stdio: ["ignore", "pipe", "pipe"] })
      : spawn(binPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code) => {
      resolve({
        label,
        ok: code === 0,
        ms: Math.round(performance.now() - t0),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

// 1. Sensores síncronos en memoria (<100ms total)
const wrangler = runWranglerAudit();
const brand = runBrandCssAudit();
const secrets = runSecretScan();

const inlineErrors = [...wrangler.errors, ...brand.errors, ...secrets.findings];
if (inlineErrors.length > 0) {
  for (const e of inlineErrors) console.error("FAIL:", e);
  process.exit(1);
}
console.log(
  `[inline] wrangler (${wrangler.checked.length} cfg) | brand (${(brand.gzBytes / 1000).toFixed(2)} kB gz < 15 kB) | secrets (${secrets.scannedFiles} files, 0 leaks) — PASS`,
);

// 2. Sensores paralelos: dependency-cruiser + ESLint AST + Turbo (typecheck + test)
// En runners CI de pocos vCPUs (ej. ubuntu-latest 2-vCPU), ejecutar análisis estático y typecheck antes
// de tests con concurrencia 1 evita inanición del scheduler en benchmarks criptográficos (<3ms / <20ms).
const depTargets = ["packages", ...(fs.existsSync("apps") ? ["apps"] : [])];
const localConcurrency = Math.max(2, Math.min(6, Math.floor(cpuCount / 2)));

let results;
if (isCi || cpuCount <= 4) {
  const staticResults = await Promise.all([
    runBin("depcruise", "depcruise", ["--config", ".dependency-cruiser.cjs", ...depTargets]),
    runBin("eslint", "eslint", ["."]),
  ]);
  const typecheckResult = await runBin("turbo(typecheck)", "turbo", [
    "run",
    "typecheck",
    "--output-logs=errors-only",
    `--concurrency=${Math.max(1, Math.min(2, cpuCount))}`,
  ]);
  const testResult = await runBin("turbo(test)", "turbo", [
    "run",
    "test",
    "--output-logs=errors-only",
    "--concurrency=1",
  ]);
  results = [...staticResults, typecheckResult, testResult];
} else {
  const staticAndTypecheck = await Promise.all([
    runBin("depcruise", "depcruise", ["--config", ".dependency-cruiser.cjs", ...depTargets]),
    runBin("eslint", "eslint", ["."]),
    runBin("turbo(typecheck)", "turbo", [
      "run",
      "typecheck",
      "--output-logs=errors-only",
      `--concurrency=${localConcurrency}`,
    ]),
  ]);
  const testResult = await runBin("turbo(test)", "turbo", [
    "run",
    "test",
    "--output-logs=errors-only",
    `--concurrency=${Math.min(3, localConcurrency)}`,
  ]);
  results = [...staticAndTypecheck, testResult];
}

let failed = false;
for (const r of results) {
  const status = r.ok ? "PASS" : "FAIL";
  console.log(`[${r.label}] ${status} (${r.ms}ms)`);
  if (!r.ok) {
    failed = true;
    if (r.stdout) process.stderr.write(`${r.stdout}\n`);
    if (r.stderr) process.stderr.write(`${r.stderr}\n`);
  }
}

const totalSec = ((performance.now() - started) / 1000).toFixed(2);
console.log(`check:fast total: ${totalSec}s`);
if (failed) {
  process.exitCode = 1;
}
