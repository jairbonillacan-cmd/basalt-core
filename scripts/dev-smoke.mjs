/**
 * Harness Smoke Test determinista de 1 comando (`pnpm dev:smoke`, <45s).
 * Arranca api-core (8787), realtime-engine (8788), web-storefront (3000) y web-studio (3001),
 * verifica endpoints críticos, HTML gzip <= 45 KB, cero Set-Cookie en SSR público y apaga todo limpiamente.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";

const isWin = process.platform === "win32";
const startedAt = performance.now();

function spawnService(name, cwd, args) {
  const pnpmBin = isWin ? "pnpm.cmd" : "pnpm";
  const child = isWin
    ? spawn("cmd.exe", ["/d", "/s", "/c", pnpmBin, ...args], {
        cwd: path.resolve(cwd),
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawn(pnpmBin, args, {
        cwd: path.resolve(cwd),
        stdio: ["ignore", "pipe", "pipe"],
      });

  let logs = "";
  child.stdout.on("data", (d) => {
    logs += d.toString();
  });
  child.stderr.on("data", (d) => {
    logs += d.toString();
  });

  const killTree = () => {
    if (!child.pid) return;
    if (isWin) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  };

  return { name, child, getLogs: () => logs, killTree };
}

async function waitForUrl(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timeout esperando ${url} (${lastErr})`);
}

const services = [
  spawnService("api-core", "apps/api-core", ["exec", "wrangler", "dev", "--port", "8787", "--inspector-port", "9233", "--ip", "127.0.0.1"]),
  spawnService("realtime-engine", "apps/realtime-engine", ["exec", "wrangler", "dev", "--port", "8788", "--inspector-port", "9234", "--ip", "127.0.0.1"]),
  spawnService("web-storefront", "apps/web-storefront", ["exec", "vite", "preview", "--port", "3000", "--host", "127.0.0.1", "--strictPort"]),
  spawnService("web-studio", "apps/web-studio", ["exec", "vite", "preview", "--port", "3001", "--host", "127.0.0.1", "--strictPort"]),
];

try {
  await Promise.all([
    waitForUrl("http://127.0.0.1:8787/health"),
    waitForUrl("http://127.0.0.1:8788/health"),
    waitForUrl("http://127.0.0.1:3000/fees"),
    waitForUrl("http://127.0.0.1:3001/"),
  ]);

  const checks = [];

  // 1. api-core /health + POST /api/v1/fees/simulate
  const apiHealth = await fetch("http://127.0.0.1:8787/health");
  const apiHealthJson = await apiHealth.json();
  if (apiHealth.status !== 200 || apiHealthJson.ok !== true) {
    throw new Error(`api-core /health falló: ${JSON.stringify(apiHealthJson)}`);
  }
  checks.push({ service: "api-core", check: "GET /health", status: apiHealth.status });

  const simRes = await fetch("http://127.0.0.1:8787/api/v1/fees/simulate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{ kind: "table", unitPriceCents: 1_000_000, qty: 1 }],
      method: "spei",
      feeBearer: "buyer",
    }),
  });
  const simJson = await simRes.json();
  if (simRes.status !== 200 || simJson.buyerTotalCents !== 1_036_192 || simJson.speiSavingsCents !== 41_296) {
    throw new Error(`api-core /fees/simulate discrepancia: ${JSON.stringify(simJson)}`);
  }
  checks.push({
    service: "api-core",
    check: "POST /api/v1/fees/simulate",
    status: simRes.status,
    buyerTotal: simJson.formatted.buyerTotal,
    speiSavings: simJson.formatted.speiSavings,
  });

  // 2. realtime-engine /health
  const rtHealth = await fetch("http://127.0.0.1:8788/health");
  const rtJson = await rtHealth.json();
  if (rtHealth.status !== 200 || rtJson.ok !== true) {
    throw new Error(`realtime-engine /health falló: ${JSON.stringify(rtJson)}`);
  }
  checks.push({ service: "realtime-engine", check: "GET /health", status: rtHealth.status });

  // 3. web-storefront / y /fees (HTML <= 45 KB gzip + zero Set-Cookie)
  for (const route of ["/", "/fees"]) {
    const sfRes = await fetch(`http://127.0.0.1:3000${route}`);
    const html = await sfRes.text();
    const htmlGzBytes = zlib.gzipSync(Buffer.from(html, "utf8"), { level: 9 }).length;
    const setCookie = sfRes.headers.get("set-cookie");
    if (sfRes.status !== 200) {
      throw new Error(`web-storefront ${route} devolvió HTTP ${sfRes.status}`);
    }
    if (setCookie !== null) {
      throw new Error(`web-storefront ${route} emitió Set-Cookie en SSR público: ${setCookie}`);
    }
    if (htmlGzBytes > 45 * 1024) {
      throw new Error(`web-storefront ${route} HTML gzip (${htmlGzBytes} B) excede 45 KB`);
    }
    if (route === "/fees" && !html.includes("Tarifas transparentes")) {
      throw new Error("web-storefront /fees no renderizó contenido SSR esperado.");
    }
    checks.push({
      service: "web-storefront",
      check: `GET ${route}`,
      status: sfRes.status,
      htmlGzipKb: Number((htmlGzBytes / 1024).toFixed(2)),
      zeroCookie: true,
    });
  }

  // 4. web-studio / (data-motion="studio")
  const stRes = await fetch("http://127.0.0.1:3001/");
  const stHtml = await stRes.text();
  if (stRes.status !== 200 || !stHtml.includes('data-motion="studio"')) {
    throw new Error(`web-studio / no contiene data-motion="studio" (HTTP ${stRes.status})`);
  }
  checks.push({
    service: "web-studio",
    check: "GET /",
    status: stRes.status,
    studioZeroMotion: true,
  });

  const report = {
    ok: true,
    errors: 0,
    durationSec: Number(((performance.now() - startedAt) / 1000).toFixed(2)),
    checks,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  const failure = {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    logs: Object.fromEntries(services.map((s) => [s.name, s.getLogs().slice(-600)])),
  };
  console.error(JSON.stringify(failure, null, 2));
  process.exitCode = 1;
} finally {
  for (const s of services) {
    s.killTree();
  }
}
