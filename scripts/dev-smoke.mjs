/**
 * Harness Smoke Test determinista de 1 comando (`pnpm dev:smoke`, <45s).
 * Arranca api-core (8787), realtime-engine (8788), web-storefront (3000) y web-studio (3001),
 * verifica endpoints críticos, HTML gzip <= 45 KB, cero Set-Cookie en SSR público y apaga todo limpiamente.
 */

import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";

function allocatePort(preferredPort) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.once("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        fallback.close(() => resolve(port));
      });
    });
    server.listen(preferredPort, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : preferredPort;
      server.close(() => resolve(port));
    });
  });
}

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

const apiPort = await allocatePort(8787);
const rtPort = await allocatePort(8788);
const wfPort = await allocatePort(8789);
const sfPort = await allocatePort(3000);
const stPort = await allocatePort(3001);
const apiInsp = await allocatePort(9233);
const rtInsp = await allocatePort(9234);
const wfInsp = await allocatePort(9235);

const services = [
  spawnService("api-core", "apps/api-core", ["exec", "wrangler", "dev", "--port", String(apiPort), "--inspector-port", String(apiInsp), "--ip", "127.0.0.1"]),
  spawnService("realtime-engine", "apps/realtime-engine", ["exec", "wrangler", "dev", "--port", String(rtPort), "--inspector-port", String(rtInsp), "--ip", "127.0.0.1"]),
  spawnService("workflows-worker", "apps/workflows-worker", ["exec", "wrangler", "dev", "--port", String(wfPort), "--inspector-port", String(wfInsp), "--ip", "127.0.0.1"]),
  spawnService("web-storefront", "apps/web-storefront", ["exec", "vite", "preview", "--port", String(sfPort), "--host", "127.0.0.1", "--strictPort"]),
  spawnService("web-studio", "apps/web-studio", ["exec", "vite", "preview", "--port", String(stPort), "--host", "127.0.0.1", "--strictPort"]),
];

try {
  await Promise.all([
    waitForUrl(`http://127.0.0.1:${apiPort}/health`),
    waitForUrl(`http://127.0.0.1:${rtPort}/health`),
    waitForUrl(`http://127.0.0.1:${wfPort}/health`),
    waitForUrl(`http://127.0.0.1:${sfPort}/fees`),
    waitForUrl(`http://127.0.0.1:${stPort}/`),
  ]);

  const checks = [];

  // 1. api-core /health + POST /api/v1/fees/simulate
  const apiHealth = await fetch(`http://127.0.0.1:${apiPort}/health`);
  const apiHealthJson = await apiHealth.json();
  if (apiHealth.status !== 200 || apiHealthJson.ok !== true || apiHealthJson.service !== "eventos-api-core") {
    throw new Error(`api-core /health falló: ${JSON.stringify(apiHealthJson)}`);
  }
  checks.push({ service: "api-core", check: "GET /health", status: apiHealth.status, port: apiPort });

  const simRes = await fetch(`http://127.0.0.1:${apiPort}/api/v1/fees/simulate`, {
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
  const rtHealth = await fetch(`http://127.0.0.1:${rtPort}/health`);
  const rtJson = await rtHealth.json();
  if (rtHealth.status !== 200 || rtJson.ok !== true || rtJson.service !== "eventos-realtime-engine") {
    throw new Error(`realtime-engine /health falló: ${JSON.stringify(rtJson)}`);
  }
  checks.push({ service: "realtime-engine", check: "GET /health", status: rtHealth.status, port: rtPort });

  // 2b. workflows-worker /health
  const wfHealth = await fetch(`http://127.0.0.1:${wfPort}/health`);
  const wfJson = await wfHealth.json();
  if (wfHealth.status !== 200 || wfJson.ok !== true || wfJson.service !== "eventos-workflows-worker") {
    throw new Error(`workflows-worker /health falló: ${JSON.stringify(wfJson)}`);
  }
  checks.push({ service: "workflows-worker", check: "GET /health", status: wfHealth.status, port: wfPort });

  // 3. web-storefront / y /fees (HTML <= 45 KB gzip + zero Set-Cookie)
  for (const route of ["/", "/fees"]) {
    const sfRes = await fetch(`http://127.0.0.1:${sfPort}${route}`);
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
  const stRes = await fetch(`http://127.0.0.1:${stPort}/`);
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
