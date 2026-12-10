/**
 * Sensor mecánico exacto de presupuesto por ruta (ADR-002 / ADR-011 Ratchet Rule).
 * Importa el `_tanstack-start-manifest_v-*.js` real emitido por Vite y suma el peso gzip
 * de TODOS los chunks JS preloaded para `/`, `/$` y `/fees` sin omitir ningún chunk.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

const ROOT = process.cwd();
const ASSETS_DIR = path.join(ROOT, "apps/web-storefront/.cloudflare/output/v1/workers/default/assets");
const BUNDLE_ASSETS_DIR = path.join(
  ROOT,
  "apps/web-storefront/.cloudflare/output/v1/workers/default/bundle/assets",
);

const LIMITS = {
  routeAppJsKb: 60,
  totalJsKb: 145,
  cssKb: 25,
};

function gzipKb(filePath) {
  const buf = fs.readFileSync(filePath);
  return zlib.gzipSync(buf, { level: 9 }).length / 1024;
}

const manifestFile = fs
  .readdirSync(BUNDLE_ASSETS_DIR)
  .find((f) => f.startsWith("_tanstack-start-manifest") && f.endsWith(".js"));

if (!manifestFile) {
  console.error("[budget] FAIL: No se encontró _tanstack-start-manifest; ejecuta build primero.");
  process.exit(1);
}

const mod = await import(pathToFileURL(path.join(BUNDLE_ASSETS_DIR, manifestFile)).href);
const manifest = mod.tsrStartManifest();
const routes = manifest.routes ?? {};
const rootPreloads = routes.__root__?.preloads ?? [];

if (rootPreloads.length === 0) {
  console.error("[budget] FAIL: __root__ sin preloads en el manifiesto.");
  process.exit(1);
}

let failed = false;

// 1. Verificar CSS total deduplicado
const cssFiles = fs
  .readdirSync(path.join(ASSETS_DIR, "assets"))
  .filter((f) => f.endsWith(".css"));
const totalCssKb = cssFiles.reduce(
  (sum, f) => sum + gzipKb(path.join(ASSETS_DIR, "assets", f)),
  0,
);
const cssOk = totalCssKb <= LIMITS.cssKb;
if (!cssOk) failed = true;
console.log(
  `[budget] Storefront CSS (${cssFiles.length} file): ${totalCssKb.toFixed(2)} kB / ${LIMITS.cssKb} kB gzip — ${cssOk ? "PASS" : "FAIL"}`,
);

// 2. Verificar cada ruta pública en el manifiesto
for (const [routeId, routeDef] of Object.entries(routes)) {
  if (routeId === "__root__") continue;

  const preloads = routeDef.preloads ?? [];
  const uniqueAll = [...new Set([...rootPreloads, ...preloads])];
  const uniqueRouteOnly = preloads.filter((p) => !rootPreloads.includes(p));

  const totalJsKb = uniqueAll.reduce(
    (sum, rel) => sum + gzipKb(path.join(ASSETS_DIR, rel.replace(/^\//, ""))),
    0,
  );
  const routeJsKb = uniqueRouteOnly.reduce(
    (sum, rel) => sum + gzipKb(path.join(ASSETS_DIR, rel.replace(/^\//, ""))),
    0,
  );

  const routeOk = routeJsKb <= LIMITS.routeAppJsKb;
  const totalOk = totalJsKb <= LIMITS.totalJsKb;
  if (!routeOk || !totalOk) failed = true;

  console.log(
    `[budget] Route ${routeId.padEnd(6)} | route JS: ${routeJsKb.toFixed(2)} kB / ${LIMITS.routeAppJsKb} kB (${routeOk ? "PASS" : "FAIL"}) | total JS (${uniqueAll.length} chunks): ${totalJsKb.toFixed(2)} kB / ${LIMITS.totalJsKb} kB (${totalOk ? "PASS" : "FAIL"})`,
  );
}

if (failed) {
  process.exit(1);
}
