/**
 * Job: cz_funnel_data_sync
 * Isolated from legacy czSync.js / run-cz-sync.
 * Manual: POST /jobs/run-cz-data-sync (session or X-Cron-Key).
 *
 * updated (granted loans) is an approximation — not exact GRANTED transition.
 */

const { randomUUID } = require('crypto');
const supabase = require('../clients/supabase');
const logger = require('../lib/logger');
const {
  INITIAL_SINCE,
  fetchAllCzPages,
  getCzApiBearerTokenDiagnostic,
} = require('../clients/czApiClient');
const {
  sanitizeTrackingDataSummary,
  normalizeJt,
  applyJtFirstValidWins,
} = require('../lib/sanitizeCzTrackingData');
const {
  mapSolicitudProfileFields,
  mergeCelularOnFunnelSync,
  nullableCelular,
  nullableSalario,
  parseCzDateOnly,
  resolveLatestCelularByCi,
} = require('../lib/czFunnelSolicitudProfile');
const { toGuardedUpsertPayloadRow } = require('../lib/czFunnelSolicitudesUpsertFreshness');
const {
  syncCdvSheetAfterHistoricoPersist: defaultCdvSheetSync,
} = require('../lib/cdvSheetSync');
const {
  OPS,
  withGranularOperation,
  withJobRuntime,
} = require('../lib/czFunnelSyncGranularOps');
const shadowFingerprints = require('../lib/czFunnelShadowFingerprints');

let cdvSheetSyncFn = defaultCdvSheetSync;

function setCdvSheetSyncForTests(fn) {
  cdvSheetSyncFn = typeof fn === 'function' ? fn : defaultCdvSheetSync;
}

async function runCdvSheetSyncFailOpen(payload) {
  try {
    await cdvSheetSyncFn(payload);
  } catch (err) {
    logger.error('CDV sheet sync failed', {
      kind: 'cdv_sheet',
      error: err && err.message ? String(err.message).slice(0, 300) : 'unknown',
    });
  }
}

function isCzApiAuthFailure(message) {
  const m = String(message || '');
  return (
    /unauthorized/i.test(m) ||
    /\b401\b/.test(m) ||
    /CZ_API_BEARER_TOKEN is not configured/i.test(m)
  );
}

const JOB_NAME = 'cz_funnel_data_sync';
const JOB_LOCK_TTL_SECONDS = 15 * 60;

const SOURCE_GRANTED = 'cz_funnel_granted_loans';
const SOURCE_SOLICITUDES = 'cz_funnel_solicitudes';
const SOURCE_SOLICITUD_ESTADOS = 'cz_funnel_solicitud_estados';
const SOURCE_ENCUESTAS = 'cz_funnel_encuestas';
const HISTORICO_UPSERT_CHUNK = 500;
const EXISTING_SUMMARY_SELECT_CHUNK = 500;

async function acquireJobLock(lockedBy) {
  const { data, error } = await supabase.rpc('acquire_job_lock', {
    p_job_name: JOB_NAME,
    p_locked_by: lockedBy,
    p_ttl_seconds: JOB_LOCK_TTL_SECONDS,
  });
  if (error) {
    throw new Error(`acquire_job_lock failed: ${error.message}`);
  }
  return data === true;
}

async function releaseJobLock(lockedBy) {
  const { error } = await supabase.rpc('release_job_lock', {
    p_job_name: JOB_NAME,
    p_locked_by: lockedBy,
  });
  if (error) {
    logger.error('release_job_lock failed', {
      jobName: JOB_NAME,
      lockedBy,
      error: error.message,
    });
  }
}

async function readCursor(sourceName) {
  const { data, error } = await supabase
    .from('cz_funnel_sync_cursors')
    .select('*')
    .eq('source_name', sourceName)
    .maybeSingle();
  if (error) {
    throw new Error(`cz_funnel_sync_cursors read failed: ${error.message}`);
  }
  return data;
}

async function writeCursor(sourceName, patch) {
  const row = {
    source_name: sourceName,
    updated_at: new Date().toISOString(),
    ...patch,
  };
  const { error } = await supabase
    .from('cz_funnel_sync_cursors')
    .upsert(row, { onConflict: 'source_name' });
  if (error) {
    throw new Error(`cz_funnel_sync_cursors write failed: ${error.message}`);
  }
}

/**
 * Mark old-base sms_contacts (credizona2_datos / prestafacil) whose
 * source_record_id matches a CI from this solicitudes upsert.
 * Safe integers only; empty list is a no-op.
 */
async function excludeOldBaseContactsByCi(cis) {
  const unique = [];
  const seen = new Set();
  for (let i = 0; i < cis.length; i += 1) {
    const n = cis[i];
    if (!Number.isSafeInteger(n)) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    unique.push(n);
  }
  if (!unique.length) return;
  const { error } = await supabase.rpc('sms_contacts_exclude_old_base_by_ci', {
    p_cis: unique,
  });
  if (error) {
    throw new Error(
      `sms_contacts_exclude_old_base_by_ci failed: ${error.message}`,
    );
  }
}

/**
 * Parse CZ datetime-ish strings to ISO or null.
 * @param {unknown} raw
 * @returns {string|null}
 */
function parseCzDateTime(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  // "2026-05-08 10:27:38" → treat as local-naive → append Z is wrong;
  // Date.parse often treats as local. Prefer replacing space with T and keep as-is UTC guess.
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function nullableInteger(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function nullableText(raw) {
  if (raw == null) return null;
  return String(raw);
}

/**
 * Trimmed text; empty / whitespace-only → null.
 * Used for email, lrw_id, and person display names.
 * @param {unknown} raw
 * @returns {string|null}
 */
function nullableTrimmedText(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

/**
 * Display name from CZ /solicitudes. Blank / missing → null (no empty strings).
 * @param {unknown} raw
 * @returns {string|null}
 */
function nullablePersonName(raw) {
  return nullableTrimmedText(raw);
}

function normalizeExtraData(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return {};
}

/**
 * Map CZ /solicitudes historico[] to child rows.
 * Does not delete. Empty / missing historico → zero rows.
 * Duplicate historico.id in one payload: last wins.
 */
function mapHistoricoRows(items, nowIso) {
  const byId = new Map();
  let received = 0;
  let skippedNoId = 0;

  for (const item of items) {
    if (!item || item.id == null) continue;
    const czId = Number(item.id);
    if (!Number.isFinite(czId)) continue;

    const hist = Array.isArray(item.historico) ? item.historico : [];
    received += hist.length;

    for (const row of hist) {
      if (!row || row.id == null || row.id === '') {
        skippedNoId += 1;
        logger.warn('CZ funnel historico row skipped', {
          kind: 'cz_funnel_historico',
          reason: 'historico_id_missing',
          cz_solicitud_id: czId,
        });
        continue;
      }
      const histId = Number(row.id);
      if (!Number.isFinite(histId)) {
        skippedNoId += 1;
        logger.warn('CZ funnel historico row skipped', {
          kind: 'cz_funnel_historico',
          reason: 'historico_id_invalid',
          cz_solicitud_id: czId,
        });
        continue;
      }

      if (byId.has(histId) && byId.get(histId).cz_solicitud_id !== czId) {
        logger.warn('CZ funnel historico id collision in payload', {
          kind: 'cz_funnel_historico',
          reason: 'historico_id_collision',
          cz_historico_id: histId,
        });
      }

      byId.set(histId, {
        cz_historico_id: histId,
        cz_solicitud_id: czId,
        solicitudes_estados_id: nullableInteger(row.solicitudes_estados_id),
        solicitudes_estados_id_anterior: nullableInteger(
          row.solicitudes_estados_id_anterior,
        ),
        estado: nullableText(row.estado),
        estado_anterior: nullableText(row.estado_anterior),
        fechahora_src: parseCzDateTime(row.fechahora),
        fechahora_raw:
          row.fechahora != null && row.fechahora !== ''
            ? String(row.fechahora)
            : null,
        extra_data: normalizeExtraData(row.extra_data),
        synced_at: nowIso,
      });
    }
  }

  return {
    rows: Array.from(byId.values()),
    received: received,
    skippedNoId: skippedNoId,
  };
}

async function upsertSolicitudEstados(rows) {
  return withGranularOperation(
    OPS.G_upsert_historico,
    async function () {
      if (!rows.length) return 0;
      let upserted = 0;
      for (let i = 0; i < rows.length; i += HISTORICO_UPSERT_CHUNK) {
        const chunk = rows.slice(i, i + HISTORICO_UPSERT_CHUNK);
        const { error } = await supabase.from(SOURCE_SOLICITUD_ESTADOS).upsert(chunk, {
          onConflict: 'cz_historico_id',
        });
        if (error) {
          logger.error('CZ funnel historico persist failed', {
            kind: 'cz_funnel_historico',
            reason: 'upsert_failed',
            chunk_size: chunk.length,
          });
          throw new Error(
            `${SOURCE_SOLICITUD_ESTADOS} upsert failed: ${error.message}`,
          );
        }
        upserted += chunk.length;
      }
      return upserted;
    },
    function (upserted) {
      return { rows_sent: rows.length, rows_returned: upserted };
    },
  );
}

async function loadExistingParentCzIds(czIds) {
  return withGranularOperation(
    OPS.B_loadExistingParentCzIds,
    async function () {
      const set = new Set();
      if (!czIds.length) return set;
      for (let i = 0; i < czIds.length; i += EXISTING_SUMMARY_SELECT_CHUNK) {
        const chunk = czIds.slice(i, i + EXISTING_SUMMARY_SELECT_CHUNK);
        const { data, error } = await supabase
          .from(SOURCE_SOLICITUDES)
          .select('cz_id')
          .in('cz_id', chunk);
        if (error) {
          throw new Error(
            `${SOURCE_SOLICITUDES} parent existence lookup failed: ${error.message}`,
          );
        }
        for (const row of data || []) {
          const id = Number(row.cz_id);
          if (Number.isFinite(id)) set.add(id);
        }
      }
      return set;
    },
    function (set) {
      return {
        rows_returned: set.size,
        cz_ids_requested: czIds.length,
      };
    },
  );
}

async function loadExistingJtByCzId(czIds) {
  return withGranularOperation(
    OPS.A_loadExistingJtByCzId,
    async function () {
      const map = new Map();
      if (!czIds.length) return map;
      for (let i = 0; i < czIds.length; i += EXISTING_SUMMARY_SELECT_CHUNK) {
        const chunk = czIds.slice(i, i + EXISTING_SUMMARY_SELECT_CHUNK);
        const { data, error } = await supabase
          .from(SOURCE_SOLICITUDES)
          .select(
            'cz_id, tracking_data_summary, celular, updated_at_src, solicitudes_estados_id',
          )
          .in('cz_id', chunk);
        if (error) {
          throw new Error(
            `${SOURCE_SOLICITUDES} existing jt lookup failed: ${error.message}`,
          );
        }
        for (const row of data || []) {
          const czId = Number(row.cz_id);
          if (!Number.isFinite(czId)) continue;
          const summary = row.tracking_data_summary;
          const jt = normalizeJt(
            summary && typeof summary === 'object' && !Array.isArray(summary)
              ? summary.jt
              : null,
          );
          map.set(czId, {
            jt: jt || null,
            summary:
              summary && typeof summary === 'object' && !Array.isArray(summary)
                ? summary
                : null,
            celular:
              row.celular != null && row.celular !== '' ? String(row.celular) : null,
            updated_at_src: row.updated_at_src,
            solicitudes_estados_id:
              row.solicitudes_estados_id != null
                ? Number(row.solicitudes_estados_id)
                : null,
          });
        }
      }
      return map;
    },
    function (map) {
      return {
        rows_returned: map.size,
        cz_ids_requested: czIds.length,
      };
    },
  );
}

async function upsertGrantedLoans(items) {
  const now = new Date().toISOString();
  const rows = [];
  for (const item of items) {
    if (!item || item.id == null) continue;
    const czId = Number(item.id);
    if (!Number.isFinite(czId)) continue;
    const updatedRaw =
      item.updated != null ? String(item.updated) : null;
    rows.push({
      cz_id: czId,
      ci: item.ci != null && item.ci !== '' ? Number(item.ci) : null,
      monto_otorgado:
        item.monto_otorgado != null && item.monto_otorgado !== ''
          ? Number(item.monto_otorgado)
          : null,
      updated_at_src: parseCzDateTime(updatedRaw),
      updated_raw: updatedRaw,
      synced_at: now,
    });
  }
  if (!rows.length) return 0;
  const { error } = await supabase.from(SOURCE_GRANTED).upsert(rows, {
    onConflict: 'cz_id',
  });
  if (error) throw new Error(`${SOURCE_GRANTED} upsert failed: ${error.message}`);
  return rows.length;
}

async function upsertSolicitudes(items, opts) {
  const now = new Date().toISOString();
  const itemsByCzId = new Map();
  const mappedRows = [];
  for (const item of items) {
    if (!item || item.id == null) continue;
    const czId = Number(item.id);
    if (!Number.isFinite(czId)) continue;
    itemsByCzId.set(czId, item);
    const updatedRaw =
      item.updated != null ? String(item.updated) : null;
    const fechaRaw =
      item.fechaReg != null ? String(item.fechaReg) : null;
    const profile = mapSolicitudProfileFields(item);
    mappedRows.push({
      cz_id: czId,
      solicitudes_estados_id:
        item.solicitudes_estados_id != null
          ? Number(item.solicitudes_estados_id)
          : null,
      usuarios_id:
        item.usuarios_id != null ? Number(item.usuarios_id) : null,
      ci: item.ci != null && item.ci !== '' ? Number(item.ci) : null,
      nombre: nullablePersonName(item.nombre),
      apellido: nullablePersonName(item.apellido),
      email: nullableTrimmedText(item.email),
      lrw_id: nullableTrimmedText(item.lrw_id),
      celular: profile.celular,
      salario: profile.salario,
      fecha_nacimiento: profile.fecha_nacimiento,
      fecha_nacimiento_status: profile.fecha_nacimiento_status,
      relacion_laboral: profile.relacion_laboral,
      fecha_reg: parseCzDateTime(fechaRaw),
      updated_at_src: parseCzDateTime(updatedRaw),
      updated_raw: updatedRaw,
      tracking_data_summary: sanitizeTrackingDataSummary(item.tracking_data),
      synced_at: now,
    });
  }

  const incomingByCzId = new Map();
  for (const row of mappedRows) {
    incomingByCzId.set(row.cz_id, Object.assign({}, row));
  }

  const allCzIds = mappedRows.map(function (r) {
    return r.cz_id;
  });
  const existingJt = await loadExistingJtByCzId(allCzIds);

  const payloadRows = [];
  const mergedByCzId = new Map();
  for (const row of mappedRows) {
    const existing = existingJt.get(row.cz_id) || null;
    const sourceItem = itemsByCzId.get(row.cz_id);
    const applied = applyJtFirstValidWins(
      row.cz_id,
      row.tracking_data_summary,
      existing && existing.jt ? existing.jt : null,
      existing && existing.summary ? existing.summary : null,
    );
    row.tracking_data_summary = applied.tracking_data_summary;
    if (applied.conflict) {
      logger.warn('CZ funnel jt conflict', applied.conflict);
    }
    row.celular = mergeCelularOnFunnelSync(
      row.celular,
      existing && existing.celular ? existing.celular : null,
    );
    const payloadRow = toGuardedUpsertPayloadRow(row, sourceItem);
    payloadRows.push(payloadRow);
    mergedByCzId.set(row.cz_id, payloadRow);
  }

  const mapped = mapHistoricoRows(items, now);
  logger.info('CZ funnel historico mapped', {
    kind: 'cz_funnel_historico',
    received: mapped.received,
    valid: mapped.rows.length,
    skipped_no_id: mapped.skippedNoId,
  });

  let parentUpserted = 0;
  let parentSkippedStale = 0;
  if (payloadRows.length) {
  const guardedResult = await withGranularOperation(
      OPS.F_guarded_upsert_solicitudes,
      async function () {
        const { data, error } = await supabase.rpc(
          'cz_funnel_upsert_solicitudes_guarded',
          {
            p_rows: payloadRows,
          },
        );
        if (error) {
          throw new Error(
            `${SOURCE_SOLICITUDES} guarded upsert failed: ${error.message}`,
          );
        }
        const parsed = data && typeof data === 'object' ? data : {};
        return {
          applied: Number(parsed.applied) || 0,
          skipped: Number(parsed.skipped) || 0,
        };
      },
      function (parsed) {
        return {
          rows_sent: payloadRows.length,
          rpc_applied: parsed.applied,
          rpc_skipped: parsed.skipped,
        };
      },
    );
    parentUpserted = guardedResult.applied;
    parentSkippedStale = guardedResult.skipped;
  }

  let histRows = mapped.rows;
  if (histRows.length) {
    const parentCzIds = [
      ...new Set(
        histRows
          .map(function (r) {
            return Number(r.cz_solicitud_id);
          })
          .filter(function (id) {
            return Number.isFinite(id);
          }),
      ),
    ];
    const parentExists = await loadExistingParentCzIds(parentCzIds);
    const missingParentCzIds = [
      ...new Set(
        histRows
          .filter(function (r) {
            return !parentExists.has(Number(r.cz_solicitud_id));
          })
          .map(function (r) {
            return Number(r.cz_solicitud_id);
          })
          .filter(function (id) {
            return Number.isFinite(id);
          }),
      ),
    ];
    if (missingParentCzIds.length > 0) {
      const sample = missingParentCzIds.slice(0, 8).join(',');
      const more =
        missingParentCzIds.length > 8
          ? ` (+${missingParentCzIds.length - 8} more)`
          : '';
      throw new Error(
        `${SOURCE_SOLICITUD_ESTADOS} upsert blocked: parent row missing after guarded upsert for cz_solicitud_id [${sample}]${more}`,
      );
    }
  }

  const histUpserted = await upsertSolicitudEstados(histRows);
  logger.info('CZ funnel historico upserted', {
    kind: 'cz_funnel_historico',
    upserted: histUpserted,
  });

  await excludeOldBaseContactsByCi(
    payloadRows
      .map((r) => r.ci)
      .filter((ci) => ci != null),
  );

  const histByCzId = new Map();
  for (const histRow of mapped.rows) {
    const parentId = Number(histRow.cz_solicitud_id);
    if (!Number.isFinite(parentId)) continue;
    if (!histByCzId.has(parentId)) {
      histByCzId.set(parentId, []);
    }
    histByCzId.get(parentId).push(histRow);
  }
  shadowFingerprints.observeSolicitudesPage({
    incomingByCzId,
    mergedByCzId,
    histByCzId,
  });

  const stats = {
    parentUpserted: parentUpserted,
    parentSkippedStale: parentSkippedStale,
    historicoUpserted: histUpserted,
  };
  if (opts && opts.returnStats === true) return stats;
  return stats.parentUpserted;
}

/**
 * Map one CZ /encuestas item to a cz_funnel_encuestas row.
 * id → cz_id (encuesta id, not solicitud id).
 * @param {object} item
 * @param {string} nowIso
 * @returns {object|null}
 */
function mapEncuestaRow(item, nowIso) {
  if (!item || item.id == null) return null;
  const czId = Number(item.id);
  if (!Number.isFinite(czId)) return null;
  return {
    cz_id: czId,
    ci: item.ci != null && item.ci !== '' ? Number(item.ci) : null,
    email: item.email != null ? String(item.email) : null,
    tipo: nullableTrimmedText(item.tipo),
    estado: nullableTrimmedText(item.estado),
    p1: nullableTrimmedText(item.p1),
    p2: nullableTrimmedText(item.p2),
    p3: nullableTrimmedText(item.p3),
    p4: nullableTrimmedText(item.p4),
    p5: nullableTrimmedText(item.p5),
    p6: nullableTrimmedText(item.p6),
    p7: nullableTrimmedText(item.p7),
    p8: nullableTrimmedText(item.p8),
    p9: nullableTrimmedText(item.p9),
    p10: nullableTrimmedText(item.p10),
    bloque_1_score_v2:
      item.bloque_1_score_v2 != null && item.bloque_1_score_v2 !== ''
        ? Number(item.bloque_1_score_v2)
        : null,
    bloque_2_score_v2:
      item.bloque_2_score_v2 != null && item.bloque_2_score_v2 !== ''
        ? Number(item.bloque_2_score_v2)
        : null,
    bloque_3_score_v2:
      item.bloque_3_score_v2 != null && item.bloque_3_score_v2 !== ''
        ? Number(item.bloque_3_score_v2)
        : null,
    bloque_4_score_v2:
      item.bloque_4_score_v2 != null && item.bloque_4_score_v2 !== ''
        ? Number(item.bloque_4_score_v2)
        : null,
    segmentacion_base: nullableTrimmedText(item.segmentacion_base),
    b_plus: nullableInteger(item.b_plus),
    version_cuestionario: nullableInteger(item.version_cuestionario),
    canal_origen: nullableTrimmedText(item.canal_origen),
    score_v2:
      item.score_v2 != null && item.score_v2 !== ''
        ? Number(item.score_v2)
        : null,
    completed_at: parseCzDateTime(item.completed_at),
    synced_at: nowIso,
  };
}

async function upsertEncuestas(items) {
  const now = new Date().toISOString();
  const rows = [];
  for (const item of items) {
    const row = mapEncuestaRow(item, now);
    if (row) rows.push(row);
  }
  if (!rows.length) return 0;
  const { error } = await supabase.from(SOURCE_ENCUESTAS).upsert(rows, {
    onConflict: 'cz_id',
  });
  if (error) throw new Error(`${SOURCE_ENCUESTAS} upsert failed: ${error.message}`);
  return rows.length;
}

/**
 * Prefix of last_sync_error marking a full-refresh pass split across runs.
 * Only while present is last_since used as the read floor of a fullRefresh source.
 */
const FULL_REFRESH_RESUME_MARKER = 'full_refresh_resume';

function resolveFullRefreshSince(cursor) {
  if (
    cursor &&
    cursor.last_since &&
    String(cursor.last_sync_error || '').startsWith(FULL_REFRESH_RESUME_MARKER)
  ) {
    return { since: String(cursor.last_since), resumed: true };
  }
  return { since: INITIAL_SINCE, resumed: false };
}

/**
 * Sync one funnel source. On failure: do not advance cursor; record error.
 *
 * fullRefresh=true: a pass reads every row from INITIAL_SINCE (stored last_since
 * is not a read floor), so historico/estado updates on older rows are re-upserted
 * even though CZ `updated` does not move on estado changes. Pages overlap one
 * second at boundaries (dedupe by id). If a run hits the page limit, the pass
 * resumes from last_since on the next run (FULL_REFRESH_RESUME_MARKER) instead of
 * restarting, so rows beyond the per-run limit are still reached. A complete
 * pass writes last_since = tip for observability and the next run starts over.
 */
async function syncSource({ sourceName, apiPath, upsertPage, fullRefresh }) {
  const result = {
    status: 'success',
    pagesFetched: 0,
    itemsFetched: 0,
    itemsUpserted: 0,
    initialSince: null,
    nextSince: null,
    error: null,
    hitPageLimit: false,
    fullRefresh: Boolean(fullRefresh),
    resumed: false,
    // true only when every row up to the CZ tip was read in this run (or the resumed pass ended).
    passComplete: false,
    boundaryStalls: 0,
  };

  try {
    const cursor = await readCursor(sourceName);
    let initialSince;
    if (fullRefresh) {
      const resolved = resolveFullRefreshSince(cursor);
      initialSince = resolved.since;
      result.resumed = resolved.resumed;
    } else {
      initialSince =
        cursor && cursor.last_since ? String(cursor.last_since) : INITIAL_SINCE;
    }
    result.initialSince = initialSince;

    const pageBundle = await fetchAllCzPages(
      apiPath,
      initialSince,
      fullRefresh ? { boundaryOverlap: true } : undefined,
    );
    result.pagesFetched = pageBundle.pagesFetched;
    result.itemsFetched = pageBundle.itemsFetched;
    result.hitPageLimit = Boolean(pageBundle.hitPageLimit);
    result.boundaryStalls = Number(pageBundle.boundaryStalls) || 0;
    if (result.boundaryStalls > 0) {
      logger.warn('CZ funnel page boundary could not overlap', {
        sourceName,
        boundaryStalls: result.boundaryStalls,
      });
    }

    const upserted = await upsertPage(pageBundle.items || []);
    result.itemsUpserted = upserted;

    if (pageBundle.incomplete && fullRefresh && pageBundle.resumeSince) {
      result.status = 'success';
      result.nextSince = String(pageBundle.resumeSince);
      result.error = `${FULL_REFRESH_RESUME_MARKER} — hit_page_limit; next run resumes from last_since`;
      await writeCursor(sourceName, {
        last_since: result.nextSince,
        last_synced_at: new Date().toISOString(),
        last_sync_status: 'success',
        last_sync_error: result.error,
      });
      return result;
    }

    if (pageBundle.incomplete) {
      // Partial run: do not advance cursor / do not claim a complete sync.
      result.status = 'success';
      result.nextSince = initialSince;
      result.error =
        'hit_page_limit — cursor not advanced; re-run to continue';
      await writeCursor(sourceName, {
        last_synced_at: new Date().toISOString(),
        last_sync_status: 'success',
        last_sync_error: result.error,
      });
      return result;
    }

    const finalCursor = pageBundle.nextSince || initialSince;
    result.nextSince = finalCursor;

    await writeCursor(sourceName, {
      last_since: finalCursor,
      last_synced_at: new Date().toISOString(),
      last_sync_status: 'success',
      last_sync_error: null,
    });
    result.passComplete = true;
  } catch (err) {
    const message = err && err.message ? String(err.message) : 'unknown';
    result.status = 'error';
    result.error = message.slice(0, 2000);
    try {
      await writeCursor(sourceName, {
        last_synced_at: new Date().toISOString(),
        last_sync_status: 'error',
        last_sync_error: result.error,
      });
    } catch (cursorErr) {
      logger.error('cz_funnel cursor error write failed', {
        sourceName,
        error: cursorErr && cursorErr.message ? cursorErr.message : 'unknown',
      });
    }
  }

  return result;
}

/**
 * On-demand /encuestas pull (Mi Plan handoff redeem). Uses the cron cursor only
 * as a read floor: never writes cz_funnel_sync_cursors and never takes the job
 * lock, so the scheduled sync is unaffected. Same idempotent upsert by cz_id.
 * Throws on API/DB failure; callers decide fail-open behavior.
 *
 * @param {{ maxPages?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<{ itemsFetched: number, itemsUpserted: number, incomplete: boolean }>}
 */
async function pullEncuestasOnDemand(opts = {}) {
  const cursor = await readCursor(SOURCE_ENCUESTAS);
  const since =
    cursor && cursor.last_since ? String(cursor.last_since) : INITIAL_SINCE;
  const pageBundle = await fetchAllCzPages('/encuestas', since, {
    maxPages: opts.maxPages != null ? opts.maxPages : 1,
    timeoutMs: opts.timeoutMs,
  });
  const itemsUpserted = await upsertEncuestas(pageBundle.items || []);
  return {
    itemsFetched: pageBundle.itemsFetched,
    itemsUpserted,
    incomplete: Boolean(pageBundle.incomplete),
  };
}

async function runCzFunnelSync() {
  const lockedBy = randomUUID();
  const acquired = await acquireJobLock(lockedBy);

  if (!acquired) {
    return {
      ok: false,
      skipped: true,
      reason: 'lock_not_acquired',
      jobName: JOB_NAME,
    };
  }

  const summary = {
    ok: true,
    jobName: JOB_NAME,
    lockedBy,
    grantedLoans: null,
    solicitudes: null,
    encuestas: null,
  };

  const estado8CandidateMap = new Map();
  async function upsertSolicitudesTrackEstado8(items) {
    const detected = require('../lib/cdvEstado8ElmAutomation').detectEstado8CandidatesFromItems(
      items,
    );
    for (const [czId, fechahora] of detected.entries()) {
      const prev = estado8CandidateMap.get(czId);
      if (!prev || Date.parse(fechahora) < Date.parse(prev)) {
        estado8CandidateMap.set(czId, fechahora);
      }
    }
    return upsertSolicitudes(items);
  }

  try {
    return await withJobRuntime('cz_funnel_data_sync', async function () {
    summary.grantedLoans = await syncSource({
      sourceName: SOURCE_GRANTED,
      apiPath: '/cdv_granted_loans',
      upsertPage: upsertGrantedLoans,
    });
    summary.solicitudes = await syncSource({
      sourceName: SOURCE_SOLICITUDES,
      apiPath: '/solicitudes',
      upsertPage: upsertSolicitudesTrackEstado8,
      // Full refresh: CZ `updated` does not move on estado changes, so
      // last_since alone would skip historico changes on older solicitudes.
      fullRefresh: true,
    });

    if (summary.solicitudes && summary.solicitudes.status !== 'error') {
      try {
        summary.cdvEstado8Elm = await require('../lib/cdvEstado8ElmAutomation').enqueueCdvEstado8FromSync(
          estado8CandidateMap,
        );
      } catch (elmAutoErr) {
        const msg =
          elmAutoErr && elmAutoErr.message ? String(elmAutoErr.message) : 'unknown';
        logger.error('cdv_estado8_elm after sync failed', {
          error: msg.slice(0, 300),
        });
        summary.cdvEstado8Elm = { ok: false, error: msg.slice(0, 300) };
      }
    }

    // Post-sync reconcile: once per job, even when solicitudes itemsFetched=0.
    // Loads persisted estado 8 from Janus → Google Sheet (fail-open).
    await runCdvSheetSyncFailOpen({
      historicoRows: [],
      solicitudes: [],
      supabase: supabase,
    });

    summary.encuestas = await syncSource({
      sourceName: SOURCE_ENCUESTAS,
      apiPath: '/encuestas',
      upsertPage: upsertEncuestas,
    });

    const sources = [summary.grantedLoans, summary.solicitudes, summary.encuestas];
    const anyHardError = sources.some((r) => r && r.status === 'error');
    summary.ok = !anyHardError;

    const authFailures = sources.filter(
      (r) => r && r.status === 'error' && isCzApiAuthFailure(r.error),
    );
    if (authFailures.length) {
      // TEMP: surface safe env shape until Railway token mismatch is resolved
      summary.tokenDiagnostic = getCzApiBearerTokenDiagnostic();
      logger.error('cz_funnel_data_sync auth failure token diagnostic', {
        tokenDiagnostic: summary.tokenDiagnostic,
        failedSources: authFailures.map((r) => ({
          error: r.error ? String(r.error).slice(0, 200) : null,
        })),
      });
    }

    logger.info('cz_funnel_data_sync completed', {
      grantedLoans: {
        status: summary.grantedLoans.status,
        pages: summary.grantedLoans.pagesFetched,
        itemsFetched: summary.grantedLoans.itemsFetched,
        itemsUpserted: summary.grantedLoans.itemsUpserted,
        error: summary.grantedLoans.error,
      },
      solicitudes: {
        status: summary.solicitudes.status,
        pages: summary.solicitudes.pagesFetched,
        itemsFetched: summary.solicitudes.itemsFetched,
        itemsUpserted: summary.solicitudes.itemsUpserted,
        error: summary.solicitudes.error,
        resumed: summary.solicitudes.resumed,
        hitPageLimit: summary.solicitudes.hitPageLimit,
        passComplete: summary.solicitudes.passComplete,
      },
      encuestas: {
        status: summary.encuestas.status,
        pages: summary.encuestas.pagesFetched,
        itemsFetched: summary.encuestas.itemsFetched,
        itemsUpserted: summary.encuestas.itemsUpserted,
        error: summary.encuestas.error,
      },
      hasTokenDiagnostic: Boolean(summary.tokenDiagnostic),
    });

    return summary;
    });
  } finally {
    await releaseJobLock(lockedBy);
  }
}

module.exports = {
  runCzFunnelSync,
  JOB_NAME,
  JOB_LOCK_TTL_SECONDS,
  SOURCE_GRANTED,
  SOURCE_SOLICITUDES,
  SOURCE_SOLICITUD_ESTADOS,
  SOURCE_ENCUESTAS,
  HISTORICO_UPSERT_CHUNK,
  EXISTING_SUMMARY_SELECT_CHUNK,
  sanitizeTrackingDataSummary,
  loadExistingJtByCzId,
  isCzApiAuthFailure,
  parseCzDateTime,
  parseCzDateOnly,
  nullableTrimmedText,
  nullablePersonName,
  nullableCelular,
  nullableSalario,
  mapSolicitudProfileFields,
  resolveLatestCelularByCi,
  normalizeExtraData,
  mapHistoricoRows,
  upsertSolicitudes,
  upsertGrantedLoans,
  upsertSolicitudEstados,
  mapEncuestaRow,
  upsertEncuestas,
  syncSource,
  FULL_REFRESH_RESUME_MARKER,
  resolveFullRefreshSince,
  pullEncuestasOnDemand,
  setCdvSheetSyncForTests,
  runCdvSheetSyncFailOpen,
  readCursor,
  writeCursor,
};
