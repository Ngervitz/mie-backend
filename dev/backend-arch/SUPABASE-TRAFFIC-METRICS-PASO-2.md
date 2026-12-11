# Paso 2 — Medición granular + shadow fingerprints

**Base:** `88559b386f28ed8c7d28d31b1a7ce64632d0564e`  
**Objetivo:** evidencia cuantitativa (7 días con flags ON). Sin optimización operativa.

## Flags (OFF por defecto)

| Variable | Efecto |
|----------|--------|
| `SUPABASE_TRAFFIC_METRICS_ENABLED` | Paso 0.1 (HTTP aggregates) |
| `SUPABASE_TRAFFIC_GRANULAR_ENABLED` | Dimensión `op` + `granular_ops` + `job_runtime` |
| `CZ_FUNNEL_SHADOW_FINGERPRINTS_ENABLED` | Log `cz_funnel_shadow_window` (solo agregados) |

Job ALS activo si cualquiera de las tres está en `true`.

## Operaciones A–H

| Op | Ubicación |
|----|-----------|
| A | `loadExistingJtByCzId` |
| B | `loadExistingParentCzIds` (después de F, sin cambio de orden) |
| C | `loadPersistedEstado8` |
| D | `resolveBasesForCandidates` |
| E | `processCdvEstado8ElmQueue` |
| F | RPC `cz_funnel_upsert_solicitudes_guarded` |
| G | `upsertSolicitudEstados` |
| H | `enqueueCdvEstado8FromSync` |

HTTP bytes/duración: mismo `global.fetch` + ALS `op`. Filas/RPC: `granular_ops` en el footer de `supabase_traffic_window`.

## Shadow

- Tres fingerprints por `cz_id`: **incoming** (post-map CZ, pre-merge), **merged** (payload RPC), **histórico** (filas mapper agrupadas).
- Serialización estable (claves ordenadas); **no** re-normaliza valores.
- Solo compara observación N vs N−1 en RAM; contadores agregados; sin hashes en logs.
- `potentially_redundant_*` ≠ operación prescindible.

## Correcciones instrumentación

- Cobertura por `window_start` (`record_samples` alineado con `totals.requests`).
- `process_boot_id` en footer.
- `supabase_traffic_window_missing` para huecos sin flush.
- Límite 8192 B por línea incluye `granular_ops` / `job_runtime`.

## Medición 7 días

Activar granular + shadow simultáneamente. Segmentar informe: hábil / fin de semana / picos / total. Incluir `job_runtime` y `shadow_cpu_ms`.

## Tests

```bash
node scripts/unit-supabase-traffic-metrics.js
node scripts/unit-cz-funnel-shadow-fingerprints.js
```