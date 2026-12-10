# ADR-003: Persistencia Relacional — PostgreSQL 17/18 + Drizzle ORM + Hyperdrive Dual + Ruta a `mx-central-1`

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Data & Backend Lead (`eventos.now`)
- **Relacionado:** [PRD](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-004](./ADR-004-realtime-inventory-sharded-do.md) · [Modelo de Datos SQL](../architecture/data-model-and-sql.md)

---

## 1. Contexto y Problema

En una plataforma de boletaje y Cashless, la base de datos es la última línea de defensa contra:
- Sobreventa de boletos/asientos (`sold_count + held_count > capacity`).
- Discrepancias financieras o doble cobro en webhooks/POS.
- Fugas de datos entre organizaciones promotoras (IDOR multi-tenant).
- Pérdida de historial si un servicio edge se reinicia o migramos de proveedor cloud.

Al mismo tiempo, Cloudflare Workers ejecuta en el borde (PoPs en México) mientras que las bases de datos PaaS como Supabase/Neon residen actualmente en EE. UU. (`us-east-1` / `us-west-2`), donde conexiones TCP/TLS directas por request pagarían `~200–350ms` de overhead de handshake. Adicionalmente, **AWS lanzó `mx-central-1` (Querétaro, 3 AZs)** con Amazon RDS for PostgreSQL totalmente operativo en 2026, abriendo la puerta a latencia de un dígito y residencia de datos estricta en México (LFPDPPP).

## 2. Opciones Consideradas

| Opción | Pros | Contras |
| :--- | :--- | :--- |
| **Opción 1: PostgreSQL 17/18 + Drizzle ORM + Dual Hyperdrive (Arranque Supabase/Neon → Escala AWS RDS `mx-central-1` Querétaro)** | ACID completo (`CHECK`, índices únicos parciales, `FOR UPDATE SKIP LOCKED`, RLS nativo); `$0` lock-in; Hyperdrive incluido gratis en Workers Paid elimina handshakes TLS y cachea lecturas en borde; migración sin cambios de código hacia **AWS RDS `mx-central-1` (Querétaro)** + `placement: { region: "aws:mx-central-1" }` al escalar. | Requiere disciplina en configuración de pooler, `prepare: true` y separación de lecturas cacheadas vs escrituras. |
| **Opción 2: Cloudflare D1 (SQLite global) como BD principal** | `$0` latencia desde Workers, cero Hyperdrive, ultra económico. | Límite de `10 GB` por BD, escritor único secuencial global (cuello de botella en múltiples festivales simultáneos), sin RLS nativo ni `SKIP LOCKED` ni ecosistemas BI/fiscales estándar Postgres; alto lock-in. |
| **Opción 3: Solo AWS RDS `mx-central-1` desde el Día 1** | Latencia `<10ms` desde PoP QRO/CDMX y residencia de datos mexicana inmediata. | Mayor carga operativa de VPC/IAM/backups/branching en Semanas 1–4 y mayor costo mínimo mensual fijo (`~$55–$90+` Multi-AZ) frente a Supabase Pro (`$25`) / Neon Launch (`~$10–$20`) en fase pre-tracción. |

## 3. Decisión

1. **Motor de Base de Datos (Fuente Única de Verdad):** **PostgreSQL 17+** (compatible con 18) accedido exclusivamente mediante **Drizzle ORM** (`drizzle-orm/postgres-js`) y driver **`postgres` (`postgres.js >= 3.4.5`)** bajo `nodejs_compat`.
2. **Estrategia Evolutiva de Hosting Postgres (Cero Cambios de Código):**
   - **Fase 0–1 (Arranque y Product-Market Fit, `<=50k` tickets/mes):** **Supabase Pro** (`$25/mes`, Postgres gestionado + PITR + dashboard SQL/advisors, deshabilitando Data API pública sobre tablas sensibles y usando conexión directa vía Hyperdrive) o **Neon Launch** (`us-east-1` / `us-west-2`), con **`placement: { region: "aws:us-east-1" }`** en el Worker `api-core` para minimizar latencia en transacciones multi-query.
   - **Fase 2–3 (Crecimiento y Residencia Mexicana, `>50k` tickets/mes):** Migración planificada (`pg_dump` / replicación lógica con `<5 min` cutover) a **Amazon RDS for PostgreSQL Multi-AZ en `mx-central-1` (Querétaro, México)** conectado vía Hyperdrive + **`placement: { region: "aws:mx-central-1" }`** en `api-core`. Esto reduce el viaje SQL de `~65ms` a **`<8ms` dentro de México** y brinda residencia territorial mexicana completa bajo LFPDPPP.
3. **Arquitectura Dual Hyperdrive (`DB_READ` y `DB_WRITE`):**
   - **`HYPERDRIVE_READ`** (`caching: { disabled: false, max_age: 60, stale_while_revalidate: 300 }`): exclusivo para lecturas públicas del catálogo, páginas de evento, perfiles `/o/{slug}` y sitemaps.
   - **`HYPERDRIVE_WRITE`** (`caching: { disabled: true }`): obligatorio para checkout, webhooks, auth, Promoter Studio, ledger Cashless y toda lectura posterior a una escritura donde un dato cacheado causaría inconsistencia.
4. **Reglas Técnicas Obligatorias de Postgres + Hyperdrive (Verificadas 2026):**
   - **Driver `postgres.js` con `prepare: true` (default):** Nunca establecer `prepare: false` sobre Hyperdrive porque desactiva el query caching de Hyperdrive (documentación oficial Hyperdrive).
   - **Prohibido `NOW()` / `CURRENT_TIMESTAMP` en queries de `HYPERDRIVE_READ`:** Las funciones `STABLE`/`VOLATILE` de Postgres invalidan automáticamente el caché de Hyperdrive (incluso dentro de comentarios SQL). En consultas cacheables, calcular el timestamp redondeado al minuto en el Worker y pasarlo como parámetro `$1`.
   - **Instanciación por invocación:** Crear el cliente `postgres(env.HYPERDRIVE_WRITE.connectionString, { max: 5, fetch_types: false })` dentro del handler de cada request (Hyperdrive mantiene el pool real persistente en origen).
   - **Prohibición absoluta de Postgres dentro de Durable Objects:** Un Durable Object de larga vida jamás abre conexiones Hyperdrive (agotaría el pool). Los DOs escriben en su SQLite local y sincronizan a PostgreSQL únicamente vía **Cloudflare Queues / Workflows**.
5. **Estándares de Esquema (`supabase-postgres-best-practices`):**
   - **Claves primarias `UUIDv7`:** Generadas en `packages/ticketing-domain` (ordenables cronológicamente, cero fragmentación B-tree, sin depender de extensiones externas y portables entre SQLite DO y Postgres).
   - **Dinero en `BIGINT` centavos:** Cero columnas `float`/`double`.
   - **Timestamps en `TIMESTAMPTZ`** y strings en `TEXT` (con `CHECK (char_length(...) <= N)` cuando aplique).
   - **Índices explícitos en todas las Foreign Keys** y columnas usadas en RLS/filtros.
   - **Row-Level Security (RLS) como defensa en profundidad:** Habilitado en todas las tablas multi-tenant, usando transacciones con `SET LOCAL app.current_user_id = ...; SET LOCAL app.current_org_id = ...;` (soportado por Hyperdrive en transaction pooling mode y reseteado automáticamente al terminar la transacción) y siempre envolviendo funciones de contexto en `(select current_setting(...))` para evaluación única por consulta (5–10× más rápido).

## 4. Consecuencias y Guardrails

- **Positivas:** Garantía matemática de cero sobreventa (`CHECK` + `UNIQUE INDEX` parcial), aislamiento multi-tenant reforzado por motor DB, costos bajos al arrancar y ruta transparente a residencia en Querétaro (`mx-central-1`).
- **Negativas:** Mantener sincronizados los contratos de escritura entre DO SQLite y Postgres requiere pruebas de integración continuas y reconciliación periódica.
- **Guardrail de Auditoría:** Un Cron Trigger nocturno (`reconcile-inventory-job`) compara totales confirmados de `orders`/`tickets` y `cashless_ledger_entries` contra los contadores desnormalizados y emite alerta crítica ante cualquier desviación `!= 0`.
