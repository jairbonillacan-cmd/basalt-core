# ADR-004: Concurrencia en Drops Masivos (50k/60s) y Mapas en Tiempo Real — Two-Tier Sharded Durable Objects + `PixiJS v8`

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Realtime Lead (`eventos.now`)
- **Relacionado:** [PRD RF-03, RF-04](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-003](./ADR-003-database-and-hyperdrive-strategy.md)

---

## 1. Contexto y Problema

En la industria de boletaje existen dos momentos de estrés extremo que colapsan arquitecturas CRUD tradicionales (como el `$wire.$entangle(..., false)` diferido de `shows.link`):
1. **Preventas virales ("Efecto Afrodise Helipad — 48 segundos"):** Hasta `50,000` usuarios concurrentes intentando comprar en `60` segundos (`~833` usuarios nuevos/s + decenas de miles de refreshes y WebSockets).
2. **Mapas de asientos y mesas VIP en tiempo real (`2,000` a `20,000` localidades):** Cientos o miles de compradores seleccionando asientos y mesas VIP simultáneamente, donde el bloqueo debe propagarse en `<100ms` y liberarse exactamente a los `10` minutos si el pago se abandona.

**Límites físicos verificados que determinan el diseño:**
- Un único Durable Object es *single-threaded* (`128 MB` RAM) con techo práctico de `~1,000 RPS` y `~1,000–2,000` WebSockets activos cómodos. Mandar `50,000` fans al mismo DO lo saturaría.
- **Cloudflare Workflows** (incluso tras el aumento de abril de 2026 a `50,000` concurrentes y `100` instancias/s por workflow) **no debe usarse para holds de 10 minutos durante un drop masivo**, ya que `100/s` por workflow sería un cuello de botella ante miles de intentos por segundo.

## 2. Opciones Consideradas

| Dimensión | Opción Elegida | Alternativas Descartadas |
| :--- | :--- | :--- |
| **Coordinación de Stock, Locks y WebSockets** | **Two-Tier Sharded Durable Objects** (SQLite Storage API + `DO Alarms` + WebSocket Hibernation API) | (a) Redis + Postgres `SKIP LOCKED` + Pusher/Ably (costo extra de Redis + Pusher en picos, mayor latencia MX→US); (b) Single DO por evento (colapsa sobre ~2,000 WS concurrentes); (c) Cloudflare Workflows por hold (límite `100/s/workflow`). |
| **Motor Visual de Mapas (Asientos + Mesas)** | **`PixiJS v8` (WebGL/WebGPU con `cullable = true`) + Overlay ARIA WCAG 2.2** | (a) CSS Grid / HTML DOM como `shows.link` (colapsa >2,000 nodos y no soporta geometrías curvas/mesas); (b) SVG puro (caída de FPS en móviles con >3,000 elementos); (c) Konva 2D (cuello de botella CPU en zoom/pan de arenas grandes). |

## 3. Decisión

### 3.1 Topología Two-Tier Sharded Durable Objects (`apps/realtime-engine`)
Todos los Durable Objects nuevos usan **`new_sqlite_classes`** en `wrangler.jsonc`, métodos **RPC nativos** (`extends DurableObject<Env>`), y ruteo determinista vía `getByName(...)` (o `idFromName` + `locationHint: "wnam"` / PoP cercano a México).

1. **Tier 1 — `InventoryCoordinatorDO` (1 por evento, o 1 por sección si el venue supera `10,000` asientos):**
   - **Rol:** Única autoridad caliente de stock (`ticket_releases`) y bloqueos de asientos/mesas (`inventory_units`, `seat_locks`) durante la venta activa.
   - **Serialización libre de race conditions:** Ejecuta `this.ctx.storage.sql.exec(...)` de forma síncrona (atomicidad física en un solo hilo). **Regla estricta:** prohibido hacer `await` entre lectura y escritura crítica y prohibido envolver peticiones con `blockConcurrencyWhile()` (reservado exclusivamente al constructor para crear tablas SQLite).
   - **Expiración de Holds sin Workflows (`DO Alarms`):** Al crear cualquier hold con `expires_at = now + 10 min`, el DO programa una única alarma (`setAlarm`) apuntando al próximo `MIN(expires_at)` pendiente en SQLite. Cuando `alarm()` dispara, libera en lote todos los holds vencidos, reprograma el siguiente `MIN(expires_at)` si quedan holds activos, emite delta a los shards y notifica a la Queue de `waitlist` si se liberó inventario.
   - **Batch Push (`50–100ms`):** Agrupa mutaciones ocurridas en una ventana de `50ms` con un entero monolítico `seq` y las empuja por RPC a los `FanOutShardDOs` activos.

2. **Tier 2 — `FanOutShardDO` (`N = 8` normal, `32–64` en modo Drop Masivo):**
   - **Rol:** Terminación masiva de WebSockets de espectadores y gestión de la **Fila Virtual (Waiting Room)** distribuida.
   - **Ruteo determinista:** `shard = hash(eventId + ":" + clientSessionId) % shardCount`. Con `64` shards, `50,000` usuarios se reparten en apenas `~780` WebSockets por shard (muy por debajo del techo cómodo).
   - **WebSocket Hibernation API (`ctx.acceptWebSocket` + `serializeAttachment`):** Mientras los fans ven el mapa o esperan turno en fila, el DO hiberna pagando **`$0` de duración en reposo**, mensajes salientes gratis y mensajes entrantes facturados `20:1`. Al despertar de hibernación, restaura `clientId`, `lastSeq` y `queueTicket` desde `ws.deserializeAttachment()`.
   - **Fila Virtual con Queue Pass HMAC:** Cuando el modo drop está activo, los shards entregan a cada usuario su posición estimada en vivo; a medida que el `InventoryCoordinatorDO` reporta capacidad de checkout disponible, los shards emiten un **Queue Pass firmado con HMAC-SHA256** (validez `10` min) que autoriza al usuario a abrir la vista de selección y checkout.

### 3.2 Motor Interactivo Unificado `PixiJS v8` (Asientos + Mesas VIP)
- **Un solo motor para todo:** Soporta secciones generales, gradas/filas numeradas y **mesas VIP con polígonos/coordenadas `(x, y)`** sobre el plano arquitectónico cargado desde R2 (reemplazando el PNG + `<select>` de `shows.link`).
- **Level of Detail (LOD) + Culling:** Vista macro muestra polígonos de secciones con disponibilidad y rango de precio; al acercar (`zoom > 1.8x`), aparecen asientos/mesas individuales con `cullable = true` y *instanced sprites* a `60 FPS`.
- **Reconciliación ante microcortes:** Cada mensaje WebSocket lleva `seq`; si el móvil pierde 4G por 15 segundos y reconecta, envía `{ type: "sync", since: lastSeq }` y recibe únicamente los deltas faltantes (o snapshot compacto si el delta es antiguo).
- **Accesibilidad WCAG 2.2 AA:** Junto al canvas WebGL, se ofrece un selector accesible por teclado ("Elegir mejores asientos disponibles" o navegación estructurada por Sección → Fila → Asiento/Mesa) sincronizado con el mismo estado de `seat_locks`.

## 4. Consecuencias y Guardrails

- **Positivas:** Latencia percibida de bloqueo en México de `25–50ms` (vs `140ms+` viajando a US-East); costo cercano a `$0` en eventos sin tráfico gracias a WebSocket Hibernation; absorción elástica de `50,000` concurrentes sin Redis ni autoscaling manual; cero sobreventa garantizada en doble capa (DO SQLite + Postgres `CHECK` / `UNIQUE`).
- **Negativas:** Mayor complejidad de inicialización ("hidratar" el `InventoryCoordinatorDO` desde PostgreSQL al publicar un evento o tras una evicción).
- **Guardrails Obligatorios:**
  1. **Hidratación Idempotente:** Si un `InventoryCoordinatorDO` despierta frío (primer uso o recuperación), reconstruye su tabla SQLite leyendo inventario confirmado de PostgreSQL a través de un RPC al Worker `api-core` (nunca abriendo Hyperdrive directo desde el DO).
  2. **Ratificación ACID en Postgres al confirmar pago:** Un hold aprobado en DO no marca el boleto como vendido hasta que `OrderFulfillmentWorkflow` confirma en PostgreSQL bajo `CHECK (sold_count + held_count <= capacity)`.
  3. **Pruebas automatizadas con `@cloudflare/vitest-pool-workers`:** Suite obligatoria probando colisiones simultáneas de `holdSeat`, expiración de `alarm()` y restauración tras hibernación de WebSockets.
