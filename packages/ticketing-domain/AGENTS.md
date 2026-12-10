# AGENTS.md — `packages/ticketing-domain` (`@eventos/ticketing-domain`, Local <= 60 líneas)

> Complementa [`AGENTS.md`](../../AGENTS.md) raíz. **Golden Path GP-1** — corazón financiero y criptográfico de `eventos.now`.

## Propósito y Fronteras
- **Responsabilidad única:** Lógica pura 100% determinista sin I/O: aritmética `Cents` (`bigint`) + IVA `16%`, firma/verificación `Ed25519` WebCrypto, `UUIDv7`, slugs/rutas reservadas y contratos Zod compartidos.
- **Tier de Riesgo por defecto:** **`🔴 Rojo`** (compuerta humana + `test:invariants` + skill `security-audit`).
- **Prohibido importar aquí:** `apps/*`, `packages/db`, `packages/ui`, `node:fs`, `node:net`, `node:http`, `postgres`, `drizzle-orm`, `stripe`, `react`. Solo WebCrypto estándar (`globalThis.crypto`) + `zod`.
- **Golden Path de referencia:** `src/money.ts` + `src/money.prop.test.ts` (y `src/qr-crypto.ts` + `src/qr-crypto.prop.test.ts`).

## Skills Obligatorias
- **Compuerta 🔴 Tier Rojo:** **`security-audit`** obligatoria antes de cambiar reglas monetarias, criptográficas o schemas de entrada.

## Invariantes Locales (Enforced por Sensores)
1. Cero `float`, cero `parseFloat`, cero `Math.random()`. Todo dinero usa `Cents` (`bigint`) y redondeo entero *half-up*.
2. Conservación exacta verificada en `10,000` iteraciones `fast-check`: `buyerTotalCents === organizerNetCents + platformFeeCents + platformVatCents + gatewayFeeCents + gatewayVatCents`.
3. `100%` cobertura de ramas/líneas/funciones en `src/money.ts` y `src/qr-crypto.ts`.
4. Toda verificación `Ed25519` valida `eventShortId` y canonización Base64URL estricta; cualquier bit alterado falla `100%`.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/ticketing-domain typecheck
pnpm --filter @eventos/ticketing-domain test:invariants
```
