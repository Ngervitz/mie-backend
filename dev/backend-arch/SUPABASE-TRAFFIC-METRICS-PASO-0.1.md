# Supabase traffic metrics — Paso 0.1

## Objetivo

Medir tráfico HTTP entre JANUS (Railway) y Supabase durante ~24 h, agregado cada **15 minutos**, sin payloads ni PII.

## Activación

| Variable | Valor | Notas |
|----------|--------|--------|
| `SUPABASE_TRAFFIC_METRICS_ENABLED` | `true` | **Obligatoria** para activar. Default: ausente / cualquier otro valor = off. |
| `SUPABASE_TRAFFIC_METRICS_BUCKET_MS` | `900000` | Opcional. Ventana de agregación. |
| `SUPABASE_TRAFFIC_METRICS_MAX_KEYS` | `500` | Opcional. Tope de series por ventana. |
| `SUPABASE_TRAFFIC_METRICS_LOG_PART_BYTES` | `8192` | Opcional. Tope por línea de log serializada (logger JSON). |

## Fragmentación de logs

Cada ventana 15 min puede emitir **varias** líneas `supabase_traffic_window` si superan ~8 KiB serializadas:

- `window_id` — estable, p. ej. `stw_<bucketStartMs>`
- `part_index` / `part_count` — 0-based; todas las partes comparten el mismo `part_count`
- `rows` — subconjunto disjunto por parte; unir por `window_id` en orden de `part_index`
- `totals`, `instrumentation_coverage`, `notes` — solo en la **última** parte (`part_index === part_count - 1`)

1. Setear variable en Railway (`mie-backend` → Variables).
2. Redeploy (solo tras gate JANUS + autorización explícita).
3. Buscar en logs: `message` = `supabase_traffic_window`.

## Desactivación

- `SUPABASE_TRAFFIC_METRICS_ENABLED=false` o eliminar la variable → redeploy, **o**
- Restart del servicio tras quitar la variable (el cliente se crea sin wrapper al boot).

## Job labels

- **Cron / jobs:** middleware en `src/routes/jobs.js` — p. ej. `cz_funnel_data_sync`, `cz_funnel_solicitudes_tip_sync`, `affiliate_attribution` (ruta dedicada `/run-affiliate-attribution` only).
- **Dashboard / API:** `http:<METHOD> <path>` vía `src/app.js`.
- **Affiliate:** desacoplado del job `czFunnelSync`; la atribución en cron propio usa `affiliate_attribution`. Tráfico disparado manualmente desde otros handlers conserva el job del request HTTP/jobs.

## Campos de bytes

| Campo | Significado |
|--------|-------------|
| `wire_*_cl_bytes` | Suma de `Content-Length` cuando existe (puede ser tamaño on-the-wire / comprimido). |
| `*_decoded_bytes` | Bytes del cuerpo **descomprimido** contados al consumir el `ReadableStream` de la respuesta (sin almacenar el cuerpo). **No** es egress facturable exacto. |
| `*_unmeasured_count` | Request/response sin CL ni stream medible. |

## Cobertura

Cada ventana incluye `instrumentation_coverage`:

- `supabase_host_matched` — requests al host de `SUPABASE_URL`.
- `res_measured_via_stream` — respuestas con conteo en stream (incluye GET sin `Content-Length`).
- `res_wire_cl_present` — respuestas con `Content-Length` en cabecera.
- `res_unmeasured` — sin medición útil de cuerpo.
- `effective_stream_decode_ratio` — `res_measured_via_stream / supabase_host_matched`.
- `instrumentation_errors` — fallos internos de la instrumentación (operación comercial sigue).

## Límites

- WebSocket Realtime no pasa por este `fetch` (ws transport).
- Storage/auth usan el mismo cliente; se agregan con paths normalizados.
- Fallos de red del `fetch` real se propagan; solo fallos de **instrumentación** son fail-open.

## Tests locales

```bash
node scripts/unit-supabase-traffic-metrics.js
```