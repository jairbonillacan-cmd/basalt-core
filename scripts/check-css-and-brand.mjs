import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const MAX_UI_CORE_CSS_GZIP_BYTES = 15 * 1024; // 15 KiB ceiling (ADR-012)

export function validateCssContent(css, fileLabel) {
  const errors = [];
  // Strip CSS comments before matching rules
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

  if (/transition\s*:\s*all\b/i.test(noComments)) {
    errors.push(`${fileLabel}: prohibido \`transition: all\` (ADR-012 / DESIGN.md). Especifica propiedades compositor.`);
  }
  if (/scale\(\s*0(?:\.0+)?\s*\)/i.test(noComments)) {
    errors.push(`${fileLabel}: prohibido \`scale(0)\` (ADR-012 / DESIGN.md). Usa scale(>=0.85).`);
  }
  if (/#837dff/i.test(noComments)) {
    errors.push(`${fileLabel}: prohibido color morado #837dff (ADR-012 / DESIGN.md).`);
  }
  if (/\.corner-cut\b/i.test(noComments)) {
    errors.push(`${fileLabel}: prohibida clase .corner-cut (ADR-012 / DESIGN.md).`);
  }
  // Verificar blur > 10px exclusivamente en `filter:` (excluyendo `backdrop-filter:`)
  const filterRe = /(^|[;{\s])filter\s*:\s*[^;{}]*blur\(\s*(\d+(?:\.\d+)?)px\s*\)/gi;
  let m;
  while ((m = filterRe.exec(noComments)) !== null) {
    const px = Number(m[2]);
    if (px > 10) {
      errors.push(`${fileLabel}: \`filter: blur(${px}px)\` excede el límite <= 10px (ADR-012 / DESIGN.md).`);
    }
  }
  return errors;
}

export function runBrandCssAudit(rootDir = process.cwd()) {
  const errors = [];
  const cssTargets = [
    "packages/ui/src/styles/tokens.css",
    "packages/ui/src/styles/motion.css",
  ];

  let combinedRaw = "";
  for (const rel of cssTargets) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) {
      errors.push(`Falta hoja de estilos canónica: ${rel}`);
      continue;
    }
    const css = fs.readFileSync(full, "utf8");
    combinedRaw += css + "\n";
    errors.push(...validateCssContent(css, rel));
  }

  // Minificación liviana determinista para comprobar techo < 15 KB gzip sin depender de build completo
  const stripped = combinedRaw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,])\s*/g, "$1")
    .trim();
  const gzBytes = zlib.gzipSync(Buffer.from(stripped, "utf8"), { level: 9 }).length;

  if (gzBytes >= MAX_UI_CORE_CSS_GZIP_BYTES) {
    errors.push(
      `@eventos/ui core CSS (${(gzBytes / 1024).toFixed(2)} KiB gzip) supera el presupuesto < 15 KiB gzip (ADR-012).`,
    );
  }

  return { gzBytes, errors };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { gzBytes, errors } = runBrandCssAudit();
  if (errors.length > 0) {
    for (const err of errors) console.error("FAIL:", err);
    process.exit(1);
  }
  console.log(
    `check:brand PASS (@eventos/ui core CSS ${(gzBytes / 1024).toFixed(2)} KiB / ${(gzBytes / 1000).toFixed(2)} kB gzip < 15 KB, 0 violaciones ADR-012).`,
  );
}
