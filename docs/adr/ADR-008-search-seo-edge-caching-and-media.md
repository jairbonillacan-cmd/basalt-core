# ADR-008: SEO Programático, Workers Cache, Búsqueda Instantánea, Media R2/Images y Dominios Custom

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Growth & Frontend Lead (`eventos.now`)
- **Relacionado:** [PRD RF-01](../prd/PRD-eventos-now.md) · [ADR-002](./ADR-002-web-framework-and-monorepo.md) · [ADR-003](./ADR-003-database-and-hyperdrive-strategy.md)

---

## 1. Contexto y Problema

El motor SEO programático de `shows.link` (`3,380` URLs ciudad/categoría/fecha/promotor/evento + JSON-LD `Event`) es un activo de adquisición orgánica poderoso, pero su implementación actual sufre tres cuellos de botella graves:
1. Home HTML de `610.8 KB` (catálogo embebido en el DOM) servido con `Cache-Control: no-store, private` (`X-Cache: Miss` en el 100% de las visitas).
2. Sitemap contaminado con perfiles sin filtro y slugs rotos (`/httpswwwinstagramcompbz`) mientras faltan ciudades clave (`/monterrey`).
3. Costos de egress crecientes si flyers/imágenes se sirven desde S3/CloudFront tradicionales al escalar a millones de vistas mensuales.

## 2. Opciones Consideradas

| Subsistema | Opción Elegida | Alternativas Descartadas |
| :--- | :--- | :--- |
| **Caché de Páginas Públicas SSR** | **Cloudflare Workers Cache (Outer Gateway Entrypoint + Cached Inner Entrypoints + `Cache-Tag` purging)** | (a) Sin caché SSR (`no-store` como `shows.link` — destruye TTFB y escala costos DB); (b) KV caching manual (consistencia eventual lenta hasta 60s y sin purga por tags); (c) Static SSG build-time (inviable para miles de eventos con disponibilidad cambiante por minuto). |
| **Motor de Búsqueda Instantánea** | **Meilisearch** (o **Typesense** como alternativa intercambiable detrás de `SearchAdapter`) | (a) JSON embebido en HTML (rompe caché y crece sin control al pasar de 150 a 2,000+ shows); (b) Algolia (costos prohibitivos al crecer búsquedas por tecla); (c) `ILIKE` / `pg_trgm` directo en Postgres (latencia MX→US y sobrecarga en la BD transaccional). |
| **Almacenamiento y Transformación Media** | **Cloudflare R2 (`$0` egress) + Cloudflare Images** | (a) AWS S3 + CloudFront (egress caro en tráfico viral de flyers HD); (b) Supabase Storage (egress limitado por cuota de plan). |
| **Dominios Personalizados de Promotores** | **Cloudflare for SaaS (`100` hostnames gratis, luego `$0.10/mes`)** | (a) Certificados manuales / proxy Nginx propio (carga operativa innecesaria). |

## 3. Decisión

### 3.1 Estrategia de Caché Edge con Workers Cache (Zero-Cookie SSR)
Siguiendo las mejores prácticas actuales de Cloudflare (`Workers Cache`):
1. **Patrón Outer + Cached Inner Entrypoint en `apps/web-storefront`:**
   - El **Outer Entrypoint** recibe la petición pública, normaliza la URL/query params (eliminando parámetros de tracking `fbclid`, `utm_*`, `gclid` de la llave de caché para maximizar *Cache Hit Ratio*), valida reglas de idioma y delega el render HTML SSR al **Cached Inner Entrypoint** sin enviar cookies de sesión.
   - El **Cached Inner Entrypoint** devuelve HTML limpio con:
     - `Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=3600`
     - `Cache-Tag`: etiquetas granulares (`feed`, `city:{slug}`, `cat:{slug}`, `org:{orgId}`, `event:{eventId}`).
2. **Invalidación Quirúrgica por Eventos:** Cuando se publica/edita un evento o una fase cambia a `sold_out` / `limited`, `OrderFulfillmentWorkflow` o `api-core` invoca purga por `Cache-Tag` (`event:{id}`, `city:{slug}`, `feed`), reflejando disponibilidad actualizada y JSON-LD `Event.offers` en `<5` segundos globalmente.
3. **Hidratación de Usuario Autenticado Sin Romper Caché:** El HTML inicial es idéntico para todos los visitantes (cache hit `>95%`); si el navegador tiene cookie de sesión, el header realiza un `GET /api/me/summary` ligero en paralelo al pintar.

### 3.2 Taxonomía SEO Limpia y Sitemaps Particionados
- **Estructura de rutas:**
  - Catálogo: `/`, `/{city}`, `/{category}`, `/{date_window}` y combinaciones válidas de 2 y 3 niveles (solo si tienen `>=1` evento activo para evitar páginas *thin content*).
  - Organizadores: `/o/{org_slug}` y `/o/{org_slug}/past-shows`.
  - Eventos: `/e/{event_slug}` (y alias `/e/{event_slug}/tickets` con `<link rel="canonical">` único hacia `/e/{event_slug}`).
- **Sitemaps particionados:** `/sitemap-index.xml` enlazando `/sitemaps/static.xml`, `/sitemaps/taxonomy.xml`, `/sitemaps/organizers.xml` y `/sitemaps/events-{page}.xml`, generados bajo demanda y cacheados 1h en Workers Cache.
- **JSON-LD estructurado:** `Organization` en Home, `BreadcrumbList` en taxonomías y `Event` completo (con `startDate` ISO-8601 + timezone explícito, `Place`, `PostalAddress`, `offers[]` con `MXN`/`USD` y `availability`, `performer[]` y `organizer`).

### 3.3 Búsqueda Instantánea (`<25ms`)
- **Arranque Fase 1 (Costo `$0–$25/mes`):** **Meilisearch** (instancia Cloud o contenedor dedicado cerca de US/MX) sincronizado asíncronamente desde **Cloudflare Queues** (`search-index-queue`) cada vez que se crea/actualiza un evento o cambia su estado de agotado.
- **Configuración de relevancia:** Sinónimos locales mexicanos (`cdmx`, `df`, `ciudad de mexico`; `mty`, `monterrey`; `gdl`, `guadalajara`; `qro`, `queretaro`), tolerancia tipográfica 1–2 caracteres, facetas por `city_slug`, `category_slug` y rango de fecha, y ordenamiento compuesto por `trending_score` + proximidad temporal.
- **Capa Edge frente a Búsqueda:** El Worker `GET /api/search` cachea durante `30s` las búsquedas frecuentes y vacías (sugerencias iniciales) en Workers Cache, reduciendo la carga sobre Meilisearch en >70%.

### 3.4 Media Pipeline (`R2` + `Cloudflare Images`) y Dominios Custom (`Cloudflare for SaaS`)
- **Uploads directos presignados a R2:** El Promoter Studio sube flyers, avatares y planos de venues vía URL presignada (validando MIME, tamaño máximo y dimensiones) al bucket privado/público `eventos-media` en **Cloudflare R2 (`$0` egress)**.
- **Transformación automática y color dominante:** **Cloudflare Images** sirve variantes responsivas `AVIF`/`WebP` (`w=512`, `w=1080`, `w=1920`) con `aspect-ratio` fijo para `CLS = 0.00`. Al subir un flyer, un Queue Consumer calcula el color dominante OKLCH calibrado (`--event-accent-lch`) y lo almacena en `events.theme_accent_lch`.
- **Dominios Custom de Promotores (`P1`):** Con **Cloudflare for SaaS** (`100` hostnames incluidos gratis, luego `$0.10/mes`), un promotor Tier 3 apunta `tickets.tempoclub.mx` (CNAME) a `custom.eventos.now`, emitiendo TLS automático y sirviendo su perfil `/o/tempoclub` y sus eventos bajo su marca propia desde el mismo Worker `apps/web-storefront`.

## 4. Consecuencias y Guardrails

- **Positivas:** Reducción de >90% del peso HTML frente a `shows.link` (`610 KB → <45 KB`), `TTFB < 50ms` en México, `$0` de costos de egreso por flyers virales, y un diferenciador B2B de marca blanca (`tickets.mi-club.mx`) por `$0.10/mes`.
- **Negativas:** Requiere mantener sincronizado el índice de Meilisearch con Postgres ante ediciones o cancelaciones.
- **Guardrails:**
  1. Re-indexación diferencial por Queue + job completo diario de consistencia para evitar eventos cancelados apareciendo en búsqueda.
  2. Nunca incluir parámetros de marketing (`utm_*`, `fbclid`, `rp`) en la llave de caché HTML (capturar `?rp=` vía cookie ligera en el cliente o endpoint no cacheado `/r/{code}`).
