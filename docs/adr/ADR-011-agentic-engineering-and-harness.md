# ADR-011: Sistema de Ingeniería Agéntica, Harness Engineering y Filosofía Operativa (`@poteto` / Cocina Michelin)

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Fundador / Arquitecto (`eventos.now`)
- **Relacionado:** [Sistema de Ingeniería Agéntica](../engineering/agentic-engineering-system.md) · [AGENTS.md](../../AGENTS.md) · [Runbook Sprint 0](../infrastructure/runbook-sprint-0.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) a [ADR-010](./ADR-010-security-observability-and-anti-bot.md)

---

## 1. Contexto y Problema

`eventos.now` será construido y operado inicialmente por **1 solo fundador/arquitecto** apoyado por agentes de IA que ejecutarán la mayor parte de la implementación, pruebas y mantenimiento — comenzando en serie y escalando después a múltiples agentes en paralelo.

En un dominio transaccional de alto riesgo (pagos no custodios en Stripe Connect y Mercado Pago Split, inventario concurrente en drops de 50,000 usuarios, criptografía `Ed25519`, políticas RLS multi-tenant y Cashless QR), operar agentes de IA de forma ingenua (prompting ad-hoc + "fábrica de PRs" sin restricciones deterministas) produce cuatro modos de falla previsibles:
1. **Amplificación de *AI slop* y entropía:** Los agentes replican cualquier patrón mediocre que exista en el repositorio; escalar agentes en paralelo sobre un bucle sin controles multiplica la deuda técnica exponencialmente.
2. **Ilusión de verificación ("compila = terminado"):** Un código que pasa `tsc` puede tener sobreventa por `await` intermedio en un Durable Object, fugas RLS, errores de centavos o romper el presupuesto de `60 KB` del Storefront.
3. **Degradación de contexto por enciclopedias de prosa:** Volcar decenas de páginas de reglas en un único `AGENTS.md` satura la ventana de contexto, hace que el modelo ignore restricciones críticas y envejece rápido.
4. **Cuello de botella de revisión humana:** Un solo fundador no puede revisar línea por línea decenas de PRs diarios sin quemarse o caer en aprobaciones superficiales (*rubber-stamping*).

## 2. Opciones Consideradas

| Opción | Pros | Contras |
| :--- | :--- | :--- |
| **Opción 1 (Elegida): Filosofía `@poteto` (*Trust First, Then Parallel* + Cocina Michelin + Ratchet Rule) combinada con Harness Engineering (`Agent = Model + Harness: Guides + Sensors`)** | Convierte la calidad en una propiedad determinista del repositorio; escala el tiempo del fundador mediante Artefactos de Verificación y Tiers de Riesgo; elimina clases completas de bugs con sensores mecánicos en `<10s` antes de paralelizar. | Exige invertir 3–5 días de Sprint 0 en construir el Harness, los Golden Paths y las *fitness functions* antes de producir features masivas. |
| **Opción 2: "Software Factory" multi-agente desde el Día 1 con prompts largos** | Alta velocidad aparente de generación de líneas de código en Semana 1. | Genera *slop* incontrolable, conflictos entre agentes, regresiones silenciosas en pagos/inventario y revisión humana colapsada en Semana 3. |
| **Opción 3: Revisión manual línea por línea de cada PR sin Harness mecánico** | Control inicial percibido alto mientras el proyecto es minúsculo. | No escala con 1 fundador; el cansancio humano deja pasar bugs sutiles (ej. `prepare: false` en Hyperdrive o fugas de `web-studio` en `web-storefront`). |

## 3. Decisión

Adoptamos formalmente la ecuación **`Agent = Model + Harness (Guides + Sensors)`** bajo la filosofía operativa de **Lauren Tan (`@poteto`)** y **Harness Engineering** como contrato vinculante del repositorio desde Sprint 0.

### 3.1 "Trust First, Then Parallel" y "The Loop Comes Before the Factory" en las Fases 0–3
No paralelizamos agentes hasta demostrar que el **bucle interno de 1 solo agente** es determinista, rápido (`<10s` en checks rápidos) y confiable:

| Fase del PRD | Modo de Operación Agéntica | Compuerta Obligatoria para Escalar Concurrencia |
| :--- | :--- | :--- |
| **Fase 0 (Semanas 1–2): Cimientos & Harness** | **1 agente en serie** + fundador diseñando la cocina (*mise en place*). | El Harness está verde en CI: `AGENTS.md` jerárquico, `feature_list.json`, `pnpm check:fast` `<10s`, Golden Paths creados, `dependency-cruiser` + ESLint AST + auditoría `wrangler.jsonc` + `fast-check` + `@cloudflare/vitest-pool-workers` + Postgres RLS operativos. |
| **Fase 1 Temprana (Semanas 3–6): Core Transaccional** | **1 agente principal (serie)** en Tier Rojo (dinero, pagos, RLS, `Ed25519`) + máx. **1 agente auxiliar** en worktree aislado solo para Tier Verde (UI/tests/docs). | `>= 15` *vertical slices* consecutivos cerrados con Artefactos de Verificación reales, tasa de revert `< 5%`, y `0` violaciones de boundaries o `size-limit`. |
| **Fase 1 Tardía y Fase 2 (Semanas 7–18): Paralelismo Controlado** | **2–4 agentes en paralelo** en `git worktrees` aislados (ej. Agente A en Storefront/PixiJS, Agente B en Promoter Studio, Agente C en CAPI/Wallets, Agente D en Expo Staff), cada uno sobre un *vertical slice* sin colisión de archivos. | Cada worktree corre su propio Postgres/Miniflare aislado; PRs clasificados por Tier de Riesgo; el fundador revisa Artefactos en Tier Amarillo y diff completo solo en Tier Rojo. |
| **Fase 3 (Semanas 19–26): Escala + GC Continuo** | **3–5 agentes en paralelo + Agente de Garbage Collection semanal** (limpieza anti-entropía, `knip`, deuda de Golden Paths). | Métricas continuas de calidad del repo (cobertura de invariantes, bundle budgets, cero drift de `wrangler types`, tasa de reversión `< 3%`). |

### 3.2 Modelo "Cocina Michelin" (Rol del Fundador vs. Agentes)
- **El Fundador = Head Chef / Arquitecto del Harness:** Diseña el menú (PRD + ADRs + `feature_list.json`), prepara las estaciones (*mise en place*: Golden Paths, tipos branded, límites de dependencias, fixtures de prueba), valida el **Pase (*Expo Pass*: Artefactos de Verificación)** en Tier Amarillo y aprueba personalmente cada plato crítico (**Tier Rojo**: pagos, dinero, RLS, criptografía, migraciones destructivas).
- **Los Agentes = Cocineros de Estación (Line Cooks) + Inspector de Pase:** Ejecutan *vertical slices* completos dentro de su estación respetando los boundaries mecánicos; ningún plato sale de la estación sin pasar todos los sensores locales y adjuntar prueba verificable en runtime.

### 3.3 Regla de "Correcciones como Código" (*Ratchet Rule* / Pirámide Invertida)
Cada vez que un agente comete un error recurrente o sutil, **queda prohibido "arreglarlo" añadiendo un párrafo largo de prosa a `AGENTS.md`**. La corrección se empuja lo más abajo posible en la pirámide determinista para apretar permanentemente el trinquete (*ratchet*) del repositorio:

```text
Nivel 1 (Base — Imposible de violar):   Constraints PostgreSQL (CHECK, UNIQUE NULLS NOT DISTINCT, RLS)
                                        + Branded Types TS (Cents, EventId, OrgId, VerifiedQrPayload)
Nivel 2 (Sensores Estáticos <5s):       dependency-cruiser + ESLint AST rules + auditoría wrangler.jsonc
                                        + wrangler types + size-limit
Nivel 3 (Sensores de Runtime y Forma):  fast-check (propiedades) + State-Machine / Model Checking
                                        + vitest-pool-workers + Postgres RLS + Playwright E2E
Nivel 4 (Cima — Mínimo indispensable):  AGENTS.md mapa ligero (<=120 líneas) + Skills bajo demanda
```

**Mapa concreto de errores → barreras mecánicas en `eventos.now`:**
- Mezclar centavos con pesos o usar `float` → Branded Type `Cents` (`bigint` interno) + `fast-check` obligatorio + ESLint prohibiendo operadores flotantes en `money.ts`.
- Importar `web-studio` o `@tanstack/react-table` en `web-storefront` → `dependency-cruiser` + `size-limit` fallan CI.
- Abrir `HYPERDRIVE_*` o `postgres.js` dentro de `apps/realtime-engine` (DOs) → `dependency-cruiser` bloquea compilación/lint.
- Usar `blockConcurrencyWhile()` fuera del `constructor` de un DO, `prepare: false` en Hyperdrive, `NOW()` en `HYPERDRIVE_READ`, o `Math.random()` en dominio/seguridad → Reglas ESLint AST personalizadas fallan en `<3s`.
- Olvidar `observability.traces.enabled: true` o `nodejs_compat`, o dejar un secreto en `vars` → Script `check:wrangler` + `gitleaks` fallan CI.
- Escribir `interface Env` manual → ESLint + check `wrangler types` drift fallan CI.

### 3.4 Protocolos Obligatorios del Agente (`pstack` + Anti-Tampering)
1. **Laziness Protocol:** Sesgo explícito hacia el **borrado de código** y el **cambio mínimo viable** que satisface el requisito. Prohibido crear capas de abstracción especulativas, genéricos prematuros o refactors no solicitados fuera del *vertical slice* activo.
2. **Attack the Premise:** Si **2 intentos consecutivos** de corregir un fallo fracasan, el agente debe **detenerse obligatoriamente**, escribir la premisa implícita que comparten ambos intentos, verificar directamente si esa premisa es falsa (con un test mínimo, log o lectura de runtime) y solo entonces diseñar el siguiente paso.
3. **Prove It Works (Runtime Verification-First):** *"Compila"*, *"pasa typecheck"* o *"debería funcionar"* **NO** constituyen evidencia de terminado. Un cambio solo es `Done` cuando produce **Artefactos de Verificación en Runtime** (ejecución de pruebas de invariantes/DOs/RLS, captura o traza Playwright en UI, delta de `size-limit`, smoke test local).
4. **Prohibición Estricta de Debilitar el Harness (*No-Cheating Rule*):** Ningún agente puede silenciar o relajar sensores para poner CI en verde. Queda estrictamente prohibido sin autorización explícita y justificada del fundador en un PR Tier Rojo:
   - Añadir `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `any` o `as unknown as T`.
   - Usar `test.skip`, `describe.skip`, borrar aserciones o reducir iteraciones de `fast-check`.
   - Subir umbrales de `size-limit` o relajar constraints SQL / políticas RLS.
   - Marcar `passes: true` en `feature_list.json` sin haber ejecutado el comando de verificación correspondiente.

## 4. Consecuencias y Guardrails

- **Positivas:** El repositorio se vuelve *anti-frágil* (cada bug encontrado una vez queda bloqueado mecánicamente para siempre); 1 solo fundador puede dirigir múltiples agentes en paralelo a partir de la segunda mitad de Fase 1 sin ahogarse en revisión manual; la ventana de contexto de cada agente permanece limpia y enfocada.
- **Negativas:** Disciplina estricta durante Sprint 0 para implementar sensores y Golden Paths antes de escribir features; falsos positivos ocasionales de reglas AST que requerirán afinación temprana.
- **Guardrails de Cumplimiento:**
  1. Ninguna feature de Fase 1 se inicia hasta que el checklist de Harness en [Runbook Sprint 0](../infrastructure/runbook-sprint-0.md) esté 100% en verde.
  2. La plantilla [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md) exige declarar explícitamente Tier de Riesgo (`Verde`/`Amarillo`/`Rojo`) y adjuntar Artefactos de Verificación ejecutados.
  3. Toda excepción temporal al Harness requiere un issue con fecha de vencimiento (`<= 7` días) y revisión humana explícita.
