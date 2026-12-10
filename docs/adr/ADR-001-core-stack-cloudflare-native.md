# ADR-001: Stack Core — 100% Cloudflare-Native TypeScript vs. Laravel Rust vs. Híbrido Rust/WASM

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Producto (`eventos.now`)
- **Relacionado:** [PRD](../prd/PRD-eventos-now.md) · [ADR-002](./ADR-002-web-framework-and-monorepo.md) · [ADR-003](./ADR-003-database-and-hyperdrive-strategy.md) · [ADR-004](./ADR-004-realtime-inventory-sharded-do.md)

---

## 1. Contexto y Problema

`eventos.now` necesita arrancar desarrollo hoy (diciembre de 2026) resolviendo simultáneamente:
1. **Latencia mínima en México** (CDMX, Querétaro, Guadalajara, Monterrey) para usuarios móviles provenientes de Instagram/WhatsApp.
2. **Resiliencia automática en preventas virales** de `50,000` usuarios en `60` segundos sin sobreventa ni caídas por bots.
3. **Máxima seguridad operacional en pagos y control de acceso** (sin apostar dinero real de organizadores sobre código beta inmaduro).
4. **Velocidad extrema de iteración** con un equipo compacto (1–3 ingenieros senior asistidos por agentes de IA) y código compartido con la app móvil Staff (`Expo`).
5. **Economía unitaria sostenible** desde `$28–$85 USD/mes` en arranque hasta `$0.003–$0.007 USD/boleto` a escala.

En el análisis previo se evaluaron tres arquitecturas de primer nivel:
- **Opción A:** `Laravel Rust` (`v0.2` beta, lanzada el 1 de diciembre de 2026) + Inertia v2 + React 19 + Rust Reverb + Laravel Durable Workflows + PostgreSQL 17 + Redis/Valkey + Cloudflare Edge.
- **Opción B:** **100% Cloudflare-Native (TypeScript estricto)** sobre Workers (`workerd` / V8 Isolates) + Workers Static Assets + TanStack Start + Two-Tier Sharded Durable Objects (SQLite + WebSocket Hibernation + Alarms) + Cloudflare Workflows + Queues + Containers + PostgreSQL 17 vía Hyperdrive.
- **Opción C:** Opción B + crate Rust compilado a WebAssembly (`wasm-bindgen` + `wasm-opt -Oz`) exclusivamente para el motor financiero en centavos.
- **Opción D (Descartada):** Monolito Laravel PHP 8.4 + Livewire + Filament v5 (el mismo stack de `shows.link`), descartado porque exige escalado manual/costoso en drops, acopla el storefront al panel y duplica contratos con la app Expo.

## 2. Factores de Decisión (Ponderados)

1. **Seguridad operacional y madurez del runtime (`20%`):** Superficie de ataque mínima, aislamiento sin IP de origen expuesta y componentes de auth/sessions/HTTP probados en producción.
2. **Velocidad real en México (`15%`):** Ejecución local en PoPs mexicanos (`CDMX`, `QRO`, `GDL`, `MTY` a `5–25ms`) frente a viajes constantes a `us-east-1` (`55–85ms` RTT).
3. **Resiliencia en drops masivos (`15%`):** Manejo nativo de picos de `50k` usuarios sin pre-calentamiento manual de réplicas ni administración de clusters Redis/Reverb.
4. **Integridad financiera (`15%`):** Precisión exacta al centavo en `BIGINT`, cero race conditions, ledger auditable.
5. **Costo total OPEX (`10%`)**, **Productividad con IA y monorepo Expo (`10%`)**, **Ecosistema de pagos MX (`8%`)** y **Portabilidad / Anti Vendor Lock-in (`7%`)**.

## 3. Comparativa Resumida

| Criterio | Peso | Opción A (`Laravel Rust`) | Opción B (`Cloudflare-Native TS`) | Opción C (`CF + Rust/WASM`) |
| :--- | :---: | :---: | :---: | :---: |
| Seguridad y madurez | `20%` | `7.5` *(beta 8 días)* | **`9.0`** | **`9.2`** |
| Velocidad real en México | `15%` | `7.5` *(sin región MX)* | **`9.5`** | `9.3` |
| Resiliencia drops 50k/60s | `15%` | `8.0` *(requiere Redis + cluster)* | **`9.5`** | `9.4` |
| Integridad financiera | `15%` | **`9.6`** | `8.6` | **`9.4`** |
| OPEX (5k / 100k / 500k) | `10%` | `7.5` | **`9.5`** | `9.3` |
| Velocidad IA & monorepo Expo | `10%` | `7.2` *(builds 1–3m, 2 lenguajes)* | **`9.5`** *(1 lenguaje, `<1s` dev)* | `8.2` *(doble toolchain)* |
| Ecosistema pagos MX (Stripe + MP) | `8%` | `7.0` *(sin SDK oficial MP)* | **`9.0`** | **`9.0`** |
| Portabilidad / Anti-Lock-in | `7%` | **`9.2`** | `6.2` *(mitigable vía PG + ports)* | `7.2` |
| **Total Ponderado** | **`100%`** | **`7.94 / 10`** | **`8.99 / 10` (Ganador Fase 1)** | **`9.03 / 10` (Evolución Fase 3)** |

## 4. Decisión

**Adoptamos la Opción B (`100% Cloudflare-Native` en TypeScript estricto)** como arquitectura de producción para las Fases 0, 1 y 2, encapsulando toda la lógica pura de dominio y aritmética monetaria en `packages/ticketing-domain` con pruebas basadas en propiedades (`fast-check`) para mantener abierta la promoción quirúrgica a **Opción C (Rust/WASM)** en Fase 3 si auditorías contables externas lo requieren.

**Por qué NO elegimos `Laravel Rust` hoy:**
- Aunque `Laravel Rust v0.2` es impresionante en throughput por vCPU (`1,774 RPS`), tiene apenas días de beta pública (1 dic. 2026), carece de Filament y de SDK oficial de Mercado Pago, no tiene región mexicana en Laravel Cloud, sufre *cold builds* de 1–3 min y expone componentes sensibles de seguridad (sesiones, auth, clustering Reverb, versionado de Workflows) a *breaking changes* pre-1.0.

**Por qué NO metemos Rust/WASM en Día 1:**
- Cloudflare Workers ya provee **`Ed25519` y `HMAC-SHA256` nativos en `crypto.subtle`** (C++/BoringSSL en host, `0 KB` de bundle), por lo que WASM no aporta valor criptográfico. Introducir `Cargo` + `wasm-pack` en Fase 1 añadiría fricción de CI/CD y de depuración en un monorepo que de otro modo es 100% TypeScript compartido entre Web, Workers, Durable Objects y App Staff Expo.

## 5. Consecuencias y Estrategia Anti Vendor Lock-in (*Escape Hatch*)

### Positivas
- **Cero servidores ni IPs de origen expuestas:** Todo el tráfico pasa por Cloudflare WAF, DDoS L3–L7, Turnstile y V8 Isolates sandboxed.
- **Latencia de un dígito/baja decena en México:** Storefront, WebSockets y Durable Objects se ejecutan en los PoPs locales de CDMX, Querétaro, Guadalajara y Monterrey (`5–25ms`).
- **Eliminación total de Redis/Valkey:** Los Durable Objects con SQLite síncrono + WebSocket Hibernation + Alarms reemplazan Redis para locks, colas de espera y pub/sub de asientos.
- **OPEX 28%–62% menor** frente a arquitectura de servidores dedicados/Laravel Cloud (`$28–$85 USD/mes` en arranque; `$330–$665 USD/mes` a 100k tickets/mes; `$1,525–$2,770 USD/mes` a 500k tickets/mes con `Better Auth` `$0/MAU` y `Cloudflare Email Service`).
- **Monorepo único TypeScript:** Schemas Zod, cálculo de centavos y validador QR `Ed25519` se comparten directamente entre API, Web y App Expo Staff.

### Negativas y Mitigaciones Obligatorias (*Guardrails*)
1. **Riesgo de Vendor Lock-in con Durable Objects y Workflows:**
   - *Guardrail 1:* **PostgreSQL 17/18 es la única fuente de verdad histórica y contable.** Los Durable Objects solo retienen estado caliente efímero de coordinación (holds de 10 min, mapa vivo durante ventas, buffer de barras) con persistencia garantizada vía Queues/Workflows a PostgreSQL.
   - *Guardrail 2:* Todo acceso a primitivos Cloudflare (`SeatCoordinator`, `JobOrchestrator`, `ObjectStorage`, `MailSender`) se declara detrás de interfaces Puerto/Adaptador estándar Web/WinterTC (`Request`/`Response`, R2 vía API S3 compatible). Migrar fuera de Cloudflare a Fly.io/AWS requeriría implementar 3 adaptadores preservando 100% del esquema SQL, React 19, Drizzle y Expo.
2. **Límite estricto de `128 MB` RAM por Worker/DO:**
   - *Guardrail:* Cargas pesadas (exportaciones CSV/Excel `>10,000` filas, generación masiva de ZIPs/PDFs o procesamiento pesado) se delegan obligatoriamente a **Cloudflare Containers** (`scale-to-zero`, hasta `4 vCPU / 12 GiB RAM`).
3. **Disciplina numérica en JavaScript/TypeScript:**
   - *Guardrail:* Prohibido usar decimales/floats para dinero. En `packages/ticketing-domain` todos los montos son enteros de centavos con tipo nominal `Cents` (`bigint` o `number` seguro validado `Number.isSafeInteger` con `BigInt` en multiplicaciones/divisiones intermedias) y `100%` de cobertura de pruebas unitarias + *property-based testing*.
