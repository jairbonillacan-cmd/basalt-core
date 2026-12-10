/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-studio-in-storefront",
      comment: "ADR-002: apps/web-storefront jamás puede importar web-studio ni @tanstack/react-table.",
      severity: "error",
      from: { path: "^apps/web-storefront/" },
      to: { path: "(^apps/web-studio/|@tanstack/react-table)" },
    },
    {
      name: "no-db-or-hyperdrive-in-do",
      comment: "ADR-003/ADR-004: apps/realtime-engine (Durable Objects) jamás puede abrir Postgres/Hyperdrive directo.",
      severity: "error",
      from: { path: "^apps/realtime-engine/" },
      to: { path: "(^packages/db/|node_modules/(postgres|drizzle-orm|pg)/)" },
    },
    {
      name: "pure-ticketing-domain",
      comment: "ADR-001/ADR-005: packages/ticketing-domain es 100% puro sin I/O, sin Node fs, sin Stripe, sin Postgres ni UI.",
      severity: "error",
      from: { path: "^packages/ticketing-domain/src/" },
      to: {
        path: "(^apps/|^packages/(db|ui)/|^node:(fs|net|http|https|tls|child_process)|node_modules/(postgres|drizzle-orm|stripe|react|react-dom)/)",
      },
    },
    {
      name: "no-heavy-ui-deps",
      comment: "ADR-012: packages/ui no puede importar apps/*, packages/db ni librerías pesadas de animación/UI.",
      severity: "error",
      from: { path: "^packages/ui/src/" },
      to: { path: "(^apps/|^packages/db/|node_modules/(framer-motion|gsap|@material/web)/)" },
    },
    {
      name: "no-cross-app-imports",
      comment: "ADR-002: Los apps solo se comunican vía Cloudflare Service Bindings o packages/* compartidos.",
      severity: "error",
      from: { path: "^apps/([^/]+)/" },
      to: {
        path: "^apps/([^/]+)/",
        pathNot: "^apps/$1/",
      },
    },
    {
      name: "no-circular-deps",
      comment: "ADR-011: Prohibidas dependencias circulares en apps/* y packages/*.",
      severity: "error",
      from: { path: "^(apps|packages)/" },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    exclude: {
      path: "(dist-playground|dist|coverage|\\.cloudflare|\\.wrangler|routeTree\\.gen\\.ts|\\.test\\.tsx?$|\\.prop\\.test\\.ts$)",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.base.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
