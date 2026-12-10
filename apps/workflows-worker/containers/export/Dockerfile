# syntax=docker/dockerfile:1.7
# F1-011 — Cloudflare Container ligero para exportaciones masivas (>10,000 filas CSV/XLSX)
# Cumple ADR-009 §3.1 (scale-to-zero, usuario no-root, sin credenciales embebidas)

FROM node:22.14-alpine AS runtime

ENV NODE_ENV=production \
    PORT=8080

RUN addgroup -S exporter && adduser -S -G exporter exporter

WORKDIR /app

# Nota: la lógica streaming CSV (`export-csv.ts`) se ejecuta dentro de `ExportContainerDO` (workerd).
# Cuando el sidecar de contenedor se empaquete con binario compilado (esbuild/rolldown), copiar aquí el bundle autocontenido sin imports workspace sin resolver.
RUN chown -R exporter:exporter /app

USER exporter

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--experimental-strip-types", "-e", "import('node:http').then(({ createServer }) => createServer((req, res) => { if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'eventos-export-container' })); return; } res.writeHead(404); res.end(); }).listen(Number(process.env.PORT || 8080), '0.0.0.0'))"]
