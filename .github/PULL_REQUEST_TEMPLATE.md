## 1. Alcance y Clasificación de Riesgo
- **Slice ID (`feature_list.json`):** `S0-XXX` / `F1-XXX` *(o `chore/gc`)*
- **ADR(s) / RF(s) relacionados:** `ADR-XXX`, `RF-XX`
- **Tier de Riesgo (marcar exactamente uno según [ADR-011](../docs/adr/ADR-011-agentic-engineering-and-harness.md)):**
  - [ ] 🟢 **Tier Verde** (docs, copy, tests, UI pura `packages/ui`, limpieza `knip` — automerge elegible con CI verde)
  - [ ] 🟡 **Tier Amarillo** (rutas Storefront/Studio, CRUD no financiero, búsqueda, CAPI, Canvas, Staff UI — revisión por artefactos)
  - [ ] 🔴 **Tier Rojo** (dinero/IVA, pagos Stripe/MP, webhooks, `Ed25519`, auth/RBAC, migraciones SQL, RLS, DOs críticos, Turnstile/Secrets — **compuerta humana + auditoría de diff obligatoria**)

### Resumen del Cambio (Máx. 3 líneas)
<!-- Qué comportamiento cambió y por qué. Sin prosa redundante. -->

---

## 2. Artefactos de Verificación en Runtime (*Expo Pass* — Obligatorio)

> **"Compila" NO es evidencia.** Marca únicamente los comandos realmente ejecutados en esta rama y pega su salida resumida o enlace al artefacto.

| Sensor / Evidencia | Estado | Salida Verificada / Ruta de Artefacto |
| :--- | :---: | :--- |
| `pnpm check:fast` (`<10s`: tsc, ESLint AST, dependency-cruiser, wrangler check) | [ ] PASS | `` |
| `pnpm test:invariants` (`fast-check`, state-machine, `vitest-pool-workers`, RLS) | [ ] PASS / N/A | `` |
| `pnpm dev:smoke` (bootstrap local + smoke runtime HTTP/WSS, `0` errores JSON) | [ ] PASS / N/A | `` |
| `pnpm test:e2e` (Playwright + `axe-core` WCAG 2.2 AA) | [ ] PASS / N/A | `artifacts/pr-evidence/...` |
| **Impacto Bundle (`size-limit` en `web-storefront`)** | [ ] PASS / N/A | JS: `XX KB / 60 KB` · CSS: `XX KB / 25 KB` · HTML: `XX KB / 45 KB` |

### Evidencia Visual / Trazas (Obligatorio si hay cambio de UI o flujo de usuario)
<!-- Adjuntar screenshots desktop/móvil antes y después o ruta al Playwright trace -->
- Desktop:
- Mobile (`390x844`):
- Trace / Logs:

---

## 3. Protocolos Agénticos y Anti-Tampering (Checklist Obligatorio)
- [ ] **Laziness Protocol:** Este PR contiene el diff más pequeño posible para resolver el slice, sin abstracciones especulativas ni refactors fuera de alcance.
- [ ] **Código borrado / simplificado:** *(Indicar líneas/archivos eliminados o `N/A`)*
- [ ] **Attack the Premise:** *(Si algún fallo requirió `>=2` intentos, documentar la premisa descartada y cómo se validó la causa raíz; si no, `N/A`)*
- [ ] **No-Cheating Rule:** Confirmo que NO agregué `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `any`, `as unknown as`, `test.skip`, ni relajé umbrales de `size-limit`/constraints SQL/RLS.
- [ ] **Ratchet Rule:** Si este PR corrige un bug, ¿se añadió un test/regla mecánica que haga imposible repetirlo? (`Sí: <referencia>` / `N/A`)
- [ ] **Tier Rojo — Rollback y Compatibilidad:** *(Solo Tier Rojo: confirmar migración expand-and-contract retrocompatible y plan de rollback)*
