# Affiliate attribution — cron (post-desacoplamiento)

La atribución **no** corre tras `POST /jobs/run-cz-data-sync`. Solo vía `POST /jobs/run-affiliate-attribution`.

## Requisitos

- Railway: `AFFILIATE_ATTRIBUTION_ENABLED=true` (exactamente `true`).
- `CRON_SECRET` configurado (mismo que otros jobs JANUS).
- **No** modificar la cadencia de `run-cz-data-sync` (funnel sync permanece en su cron actual, p. ej. cada 2 min).

## cron-job.org

Crear **un** job (o dos equivalentes) con:

| Campo | Valor |
|-------|--------|
| URL | `https://s.credizona.net/jobs/run-affiliate-attribution` |
| Método | `POST` |
| Header | `X-Cron-Key: <CRON_SECRET>` |
| Body | `{}` |
| Zona horaria | `America/Montevideo` |
| Expresión cron | `5 8,20 * * *` |
| Horarios locales | **08:05** y **20:05** |

Si la UI solo acepta UTC y no TZ: usar `5 11,23 * * *` (equivale a 08:05 / 20:05 en Uruguay cuando UTC−3).

## Verificación

1. Tras deploy: `POST /jobs/run-cz-data-sync` → respuesta sin campo `affiliateAttribution`.
2. Tras cron o llamada manual: logs `affiliate_attribution completed` con `processed` / `attributed`.
3. Directorio afiliados: solicitudes pueden mostrar “Sin evaluar” hasta el próximo run programado (esperado).

## Rollback operativo

- Deshabilitar el cron en cron-job.org.
- Opcional: volver a encadenar en código (no recomendado por egress).