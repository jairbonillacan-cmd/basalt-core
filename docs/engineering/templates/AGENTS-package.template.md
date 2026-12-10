# AGENTS.md — `<apps/nombre-o-packages/nombre>` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../../AGENTS.md) raíz. Solo contiene reglas exclusivas de esta estación.

## Propósito y Fronteras
- **Responsabilidad única:** `<describir en 1 línea>`
- **Tier de Riesgo por defecto:** `🟢 Verde` / `🟡 Amarillo` / `🔴 Rojo`
- **Prohibido importar aquí:** `<ej. apps/web-studio, packages/db, postgres, node:fs>`
- **Golden Path de referencia:** `<ruta al módulo canónico de esta carpeta>`

## Skills Obligatorias
- **Ejecutar PRIMERO (cuando aplique):** `<ej. modern-web-guidance (FIRST en toda tarea HTML/CSS/DOM/React) | supabase-postgres-best-practices | durable-objects>`
- **Core de esta estación:** `<lista exacta desde docs/engineering/agentic-engineering-system.md §2.4>`
- **Situacionales (bajo demanda):** `<ej. animate, animation-performance, review-animations, prototype>`
- **Compuerta Tier Rojo:** Si el cambio toca dinero/IVA, pasarelas, webhooks, `Ed25519`, Auth/RBAC, migraciones/RLS, DOs de inventario/cashless o Turnstile/Secrets, cargar obligatoriamente **`security-audit`**.

## Invariantes Locales (Enforced por Sensores)
1. `<Invariante 1 específico de este paquete/app>`
2. `<Invariante 2 específico de este paquete/app>`
3. `<Invariante 3 específico de este paquete/app>`

## Comandos de Verificación Local
```bash
pnpm --filter <@eventos/paquete> check
pnpm --filter <@eventos/paquete> test
```

## Artefactos de Verificación Requeridos en PR
- `<ej. salida fast-check / vitest-pool-workers / screenshot Playwright / size-limit>`
