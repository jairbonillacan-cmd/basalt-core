# AGENTS.md — `apps/mobile-staff` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Solo contiene reglas exclusivas de la App Móvil Staff Offline-First (`eventos.now Staff`).

## Propósito y Fronteras
- **Responsabilidad única:** Motor offline-first de control de acceso en puerta (Expo + VisionCamera 60fps + `expo-sqlite` WAL + verificación `Ed25519 < 3ms` + sync delta multi-puerta).
- **Tier de Riesgo por defecto:** `🔴 Rojo` (criptografía `Ed25519`, revocación de nonces, resolución determinista de conflictos multi-puerta, tokens acotados por evento).
- **Prohibido importar aquí:** `apps/*`, `packages/db`, `packages/ui`, `postgres`, `node:fs`, llaves privadas `Ed25519`.
- **Golden Path de referencia:** `src/crypto/offline-verifier.ts` + `src/db/sqlite-wal-store.ts`.

## Skills Obligatorias
- **Core de esta estación:** `animate-expo` (feedback 60fps en UI thread, hápticos emparejados con visual, `reduceMotion` nativo).
- **Compuerta Tier Rojo:** `security-audit` obligatoria en todo PR.

## Invariantes Locales (Enforced por Sensores)
1. Validación en puerta 100% modo avión (cero red): `Ed25519 < 3ms`, escaneo local completo `< 50ms`, carga de manifiesto de `20,000` boletos en `< 2s`.
2. Jamás persistir ni recibir llaves privadas `Ed25519` en dispositivos Staff; únicamente llaves públicas SPKI por `keyVersion` con soporte de rotación simultánea.
3. Cero `Math.random()`, cero `any`, resolución determinista de conflictos multi-puerta por orden total `(scannedAtMs, deviceId, scanId)` e idempotencia por `scanId` (`UUIDv7`).
4. Feedback del escáner 60fps (`16.6ms` budget) solo anima `transform` + `opacity` con `ease-out` `< 120ms`, respeta `reduceMotion` y usa cooldown anti doble-lectura.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/mobile-staff typecheck
pnpm --filter @eventos/mobile-staff test
```

## Artefactos de Verificación Requeridos en PR
- Prueba modo avión `Ed25519 < 3ms` + check-in total `< 50ms` (con `fetch` bloqueado).
- Prueba de resolución determinista de conflictos multi-puerta en cualquier orden de sync.
- Benchmark de ingesta de `20,000` boletos en WAL store `< 2s` + consulta O(1).
