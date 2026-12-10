/**
 * eslint-plugin-eventos — Sensores AST mecánicos de eventos.now (ADR-011 / ADR-012).
 * Bloquea anti-patrones estructurales en <3s sin inflar AGENTS.md con prosa.
 */

const normalizePath = (filename) => String(filename || "").replace(/\\/g, "/");

const CRITICAL_RANDOM_PATHS = [
  "/packages/ticketing-domain/",
  "/apps/api-core/",
  "/apps/realtime-engine/",
  "/apps/workflows-worker/",
];

const VOLATILE_SQL_RE = /\b(NOW\s*\(\s*\)|CURRENT_TIMESTAMP|CURRENT_DATE|RANDOM\s*\(\s*\))/i;
const FORBIDDEN_UI_IMPORTS = [
  "framer-motion",
  "gsap",
  "@material/web",
  "devand-ui/styles.css",
  "devand-ui/reset.css",
  "devand-ui/themes-data",
];

function isInsideConstructor(node) {
  let cur = node.parent;
  while (cur) {
    if (cur.type === "MethodDefinition" && cur.kind === "constructor") {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

export const eventosPlugin = {
  meta: {
    name: "eslint-plugin-eventos",
    version: "1.0.0",
  },
  rules: {
    /** 1. Prohibir Math.random() en dominio, pagos, DOs y workflows (ADR-010) */
    "no-math-random-in-critical": {
      meta: {
        type: "problem",
        docs: { description: "Disallow Math.random() in security/domain workers; use crypto.getRandomValues or crypto.randomUUID." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!CRITICAL_RANDOM_PATHS.some((p) => file.includes(p)) || /\.test\.[cm]?[jt]sx?$/.test(file)) {
          return {};
        }
        return {
          CallExpression(node) {
            if (
              node.callee.type === "MemberExpression" &&
              node.callee.object.type === "Identifier" &&
              node.callee.object.name === "Math" &&
              node.callee.property.type === "Identifier" &&
              node.callee.property.name === "random"
            ) {
              context.report({
                node,
                message: "Prohibido Math.random() en rutas críticas (ADR-010). Usa crypto.getRandomValues() o crypto.randomUUID().",
              });
            }
          },
        };
      },
    },

    /** 2. Prohibir aritmética flotante en money* (ADR-001 / ADR-005) */
    "no-float-money-ops": {
      meta: {
        type: "problem",
        docs: { description: "Disallow floating-point literals, parseFloat, or Number() casts inside money modules." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!/\/packages\/ticketing-domain\/src\/money[^/]*\.[jt]s$/.test(file) || /\.test\.[jt]s$/.test(file)) {
          return {};
        }
        return {
          Literal(node) {
            if (typeof node.value === "number" && !Number.isInteger(node.value)) {
              context.report({
                node,
                message: "Prohibido literal decimal en money* (ADR-005). Usa enteros Cents (bigint) y basis points (bps).",
              });
            }
          },
          CallExpression(node) {
            const isParseFloat =
              (node.callee.type === "Identifier" && node.callee.name === "parseFloat") ||
              (node.callee.type === "MemberExpression" &&
                node.callee.object.type === "Identifier" &&
                node.callee.object.name === "Number" &&
                node.callee.property.type === "Identifier" &&
                node.callee.property.name === "parseFloat");
            if (isParseFloat) {
              context.report({
                node,
                message: "Prohibido parseFloat en money* (ADR-005). Usa parseo estricto de enteros Cents (bigint).",
              });
            }
          },
        };
      },
    },

    /** 3. blockConcurrencyWhile solo dentro del constructor de *.do.ts (ADR-004) */
    "no-do-block-concurrency-outside-ctor": {
      meta: {
        type: "problem",
        docs: { description: "Disallow blockConcurrencyWhile() outside constructor in Durable Object files." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!/\.do\.[jt]s$/.test(file)) return {};
        return {
          CallExpression(node) {
            if (
              node.callee.type === "MemberExpression" &&
              node.callee.property.type === "Identifier" &&
              node.callee.property.name === "blockConcurrencyWhile" &&
              !isInsideConstructor(node)
            ) {
              context.report({
                node,
                message: "blockConcurrencyWhile() solo está permitido en el constructor del Durable Object (ADR-004).",
              });
            }
          },
        };
      },
    },

    /** 4. Prohibir prepare: false en postgres.js sobre Hyperdrive (ADR-003) */
    "no-hyperdrive-prepare-false": {
      meta: {
        type: "problem",
        docs: { description: "Disallow prepare: false when configuring postgres.js for Cloudflare Hyperdrive." },
        schema: [],
      },
      create(context) {
        return {
          Property(node) {
            const keyName =
              node.key.type === "Identifier"
                ? node.key.name
                : node.key.type === "Literal"
                  ? String(node.key.value)
                  : "";
            if (keyName === "prepare" && node.value.type === "Literal" && node.value.value === false) {
              context.report({
                node,
                message: "Prohibido prepare: false en Hyperdrive (ADR-003). Mantén prepare: true para query caching y prepared statements.",
              });
            }
          },
        };
      },
    },

    /** 5. Prohibir funciones SQL volátiles (NOW/CURRENT_TIMESTAMP/RANDOM) en módulos con HYPERDRIVE_READ (ADR-003) */
    "no-volatile-sql-in-hyperdrive-read": {
      meta: {
        type: "problem",
        docs: { description: "Disallow volatile SQL functions in files using HYPERDRIVE_READ." },
        schema: [],
      },
      create(context) {
        const text = context.sourceCode.getText();
        if (!text.includes("HYPERDRIVE_READ")) return {};
        return {
          TemplateElement(node) {
            if (VOLATILE_SQL_RE.test(node.value.raw)) {
              context.report({
                node,
                message: "Prohibido NOW()/CURRENT_TIMESTAMP/RANDOM() con HYPERDRIVE_READ (ADR-003). Pasa nowMinuteIso truncado como parámetro.",
              });
            }
          },
          Literal(node) {
            if (typeof node.value === "string" && VOLATILE_SQL_RE.test(node.value)) {
              context.report({
                node,
                message: "Prohibido NOW()/CURRENT_TIMESTAMP/RANDOM() con HYPERDRIVE_READ (ADR-003). Pasa nowMinuteIso truncado como parámetro.",
              });
            }
          },
        };
      },
    },

    /** 6. Prohibir declarar interface Env / type Env manual en apps/* (ADR-002 / ADR-010) */
    "no-manual-env-interface": {
      meta: {
        type: "problem",
        docs: { description: "Disallow hand-written Env interfaces in apps/*; generate via wrangler types." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!file.includes("/apps/") || file.endsWith("worker-configuration.d.ts")) return {};
        return {
          TSInterfaceDeclaration(node) {
            if (node.id.name === "Env") {
              context.report({
                node,
                message: "Prohibido escribir `interface Env` a mano (ADR-002/ADR-010). Ejecuta `pnpm run cf-typegen` (`wrangler types`).",
              });
            }
          },
          TSTypeAliasDeclaration(node) {
            if (node.id.name === "Env") {
              context.report({
                node,
                message: "Prohibido escribir `type Env` a mano (ADR-002/ADR-010). Ejecuta `pnpm run cf-typegen` (`wrangler types`).",
              });
            }
          },
        };
      },
    },

    /** 7. Prohibir console.log/error no estructurado en apps/* (ADR-010) */
    "no-unstructured-console": {
      meta: {
        type: "problem",
        docs: { description: "Disallow unstructured console.log/error in Worker apps; use JSON structured logger." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!file.includes("/apps/") || /\.test\.[cm]?[jt]sx?$/.test(file)) return {};
        return {
          CallExpression(node) {
            if (
              node.callee.type === "MemberExpression" &&
              node.callee.object.type === "Identifier" &&
              node.callee.object.name === "console" &&
              node.callee.property.type === "Identifier" &&
              (node.callee.property.name === "log" || node.callee.property.name === "error")
            ) {
              context.report({
                node,
                message: "Prohibido console.log/error directo en apps/* (ADR-010). Usa el logger JSON estructurado con redactor PII.",
              });
            }
          },
        };
      },
    },

    /** 8. Prohibir violaciones de Marca v2.2.0 y librerías de animación prohibidas (ADR-012 / DESIGN.md) */
    "no-brand-or-motion-violations": {
      meta: {
        type: "problem",
        docs: { description: "Block forbidden competitor brand colors (#837dff), .corner-cut, and monolithic devand-ui/heavy motion imports." },
        schema: [],
      },
      create(context) {
        const file = normalizePath(context.filename);
        if (!file.includes("/packages/ui/") && !file.includes("/apps/web-storefront/") && !file.includes("/apps/web-studio/")) {
          return {};
        }
        return {
          ImportDeclaration(node) {
            const src = String(node.source.value || "");
            if (FORBIDDEN_UI_IMPORTS.some((bad) => src === bad || src.includes(bad))) {
              context.report({
                node,
                message: `Import prohibido "${src}" (ADR-012). Usa los primitivos nativos y físicas de @eventos/ui sin bloat.`,
              });
            }
          },
          Literal(node) {
            if (typeof node.value !== "string") return;
            if (/#837dff/i.test(node.value)) {
              context.report({
                node,
                message: "Color #837dff prohibido (ADR-012 / DESIGN.md). Usa tokens oficiales --ev-* (OLED + Signal Green #00C853).",
              });
            }
            if (/\bcorner-cut\b/.test(node.value)) {
              context.report({
                node,
                message: "Clase .corner-cut prohibida (ADR-012 / DESIGN.md). Usa radios táctiles --ev-radius-* en rem.",
              });
            }
          },
        };
      },
    },
  },
};

export default eventosPlugin;
