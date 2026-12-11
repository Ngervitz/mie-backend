'use strict';

const { randomUUID } = require('crypto');
const { URL } = require('url');
const logger = require('./logger');
const {
  getSupabaseTrafficJob,
} = require('./supabaseTrafficJobContext');
const {
  getSupabaseTrafficOperation,
} = require('./supabaseTrafficOperationContext');
const shadowFingerprints = require('./czFunnelShadowFingerprints');

const DEFAULT_BUCKET_MS = 900_000;
const DEFAULT_MAX_KEYS = 500;
const DEFAULT_LOG_PART_BYTES = 8192;
const LOG_MESSAGE = 'supabase_traffic_window';

const WINDOW_LOG_NOTES = {
  wire_bytes:
    'Suma de Content-Length cuando el servidor lo envía; puede incluir compresión on-the-wire.',
  decoded_bytes:
    'Bytes del cuerpo descomprimido contados al consumir el stream; no usar como egress facturable exacto.',
  res_unmeasured:
    'Respuestas donde no hubo body ni CL ni conteo de stream (p. ej. error antes de leer).',
};

/** @type {Map<string, object>} */
let buckets = new Map();

/** @type {Map<number, object>} */
let coverageByBucket = new Map();

/** @type {Map<string, object>} granular op aggregates */
let granularBuckets = new Map();

/** @type {Map<string, object>} job runtime aggregates */
let jobRuntimeBuckets = new Map();

/** @type {number | null} */
let lastFlushedBucketStart = null;

const PROCESS_BOOT_ID = randomUUID();

let flushTimer = null;
let supabaseOrigin = null;
/** @type {string | null} */
let supabaseUrlOverride = null;
let enabled = process.env.SUPABASE_TRAFFIC_METRICS_ENABLED === 'true';

function metricsLogEnabled() {
  return process.env.SUPABASE_TRAFFIC_METRICS_ENABLED === 'true';
}

function granularEnabled() {
  return process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED === 'true';
}

function instrumentationActive() {
  return enabled || metricsLogEnabled() || granularEnabled();
}

function createEmptyCoverage() {
  return {
    fetch_invocations: 0,
    supabase_host_matched: 0,
    record_samples: 0,
    responses_no_body: 0,
    res_measured_via_stream: 0,
    res_wire_cl_present: 0,
    res_unmeasured: 0,
    req_wire_cl_present: 0,
    req_body_decoded_measured: 0,
    req_unmeasured: 0,
    instrumentation_errors: 0,
  };
}

function getCoverageForBucketStart(bucketStart) {
  if (!coverageByBucket.has(bucketStart)) {
    coverageByBucket.set(bucketStart, createEmptyCoverage());
  }
  return coverageByBucket.get(bucketStart);
}

function getLogPartByteLimit() {
  const raw = parseInt(
    process.env.SUPABASE_TRAFFIC_METRICS_LOG_PART_BYTES ||
      String(DEFAULT_LOG_PART_BYTES),
    10,
  );
  return Number.isFinite(raw) && raw > 512 ? raw : DEFAULT_LOG_PART_BYTES;
}

function getConfig() {
  const bucketMs = parseInt(
    process.env.SUPABASE_TRAFFIC_METRICS_BUCKET_MS || String(DEFAULT_BUCKET_MS),
    10,
  );
  const maxKeys = parseInt(
    process.env.SUPABASE_TRAFFIC_METRICS_MAX_KEYS || String(DEFAULT_MAX_KEYS),
    10,
  );
  return {
    bucketMs: Number.isFinite(bucketMs) && bucketMs > 0 ? bucketMs : DEFAULT_BUCKET_MS,
    maxKeys: Number.isFinite(maxKeys) && maxKeys > 0 ? maxKeys : DEFAULT_MAX_KEYS,
    logPartBytes: getLogPartByteLimit(),
  };
}

function serializedLoggerLineBytes(meta) {
  return Buffer.byteLength(
    JSON.stringify({
      level: 'info',
      message: LOG_MESSAGE,
      timestamp: new Date().toISOString(),
      meta,
    }),
    'utf8',
  );
}

function buildWindowTotals(rows) {
  const totals = {
    requests: 0,
    wire_req_cl_bytes: 0,
    req_body_decoded_bytes: 0,
    wire_res_cl_bytes: 0,
    res_decoded_bytes: 0,
    duration_ms_sum: 0,
  };
  for (const row of rows) {
    totals.requests += row.requests;
    totals.wire_req_cl_bytes += row.wire_req_cl_bytes;
    totals.req_body_decoded_bytes += row.req_body_decoded_bytes;
    totals.wire_res_cl_bytes += row.wire_res_cl_bytes;
    totals.res_decoded_bytes += row.res_decoded_bytes;
    totals.duration_ms_sum += row.duration_ms_sum;
  }
  return totals;
}

/**
 * Partition window rows into logger metas that each fit within byteLimit.
 * @param {object} params
 * @returns {object[]}
 */
function packWindowRowsIntoLogParts(params) {
  const byteLimit = params.byteLimit || getLogPartByteLimit();
  const {
    window_id,
    window_start,
    window_end,
    rows,
    totals,
    instrumentation_coverage,
  } = params;

  const process_boot_id = params.process_boot_id;
  const granular_ops = params.granular_ops;
  const job_runtime = params.job_runtime;

  function buildMeta(partIndex, partCount, rowSlice, withFooter) {
    const meta = {
      window_id,
      window_start,
      window_end,
      part_index: partIndex,
      part_count: partCount,
      rows: rowSlice,
    };
    if (withFooter) {
      meta.totals = totals;
      meta.instrumentation_coverage = instrumentation_coverage;
      meta.notes = WINDOW_LOG_NOTES;
      if (process_boot_id) {
        meta.process_boot_id = process_boot_id;
      }
      if (granular_ops && granular_ops.length) {
        meta.granular_ops = granular_ops;
      }
      if (job_runtime && job_runtime.length) {
        meta.job_runtime = job_runtime;
      }
    }
    return meta;
  }

  function fits(partIndex, partCount, rowSlice, withFooter) {
    return (
      serializedLoggerLineBytes(
        buildMeta(partIndex, partCount, rowSlice, withFooter),
      ) <= byteLimit
    );
  }

  /** @type {object[][]} */
  let rowGroups = [];
  let batch = [];
  for (const row of rows) {
    const next = batch.concat(row);
    if (batch.length > 0 && !fits(0, 1, next, false)) {
      rowGroups.push(batch);
      batch = [row];
    } else {
      batch = next;
    }
    if (batch.length === 1 && !fits(0, 1, batch, false)) {
      rowGroups.push(batch);
      batch = [];
    }
  }
  if (batch.length) {
    rowGroups.push(batch);
  }
  if (!rowGroups.length) {
    rowGroups.push([]);
  }

  let guard = 0;
  while (guard < 5000) {
    guard += 1;
    const partCount = rowGroups.length;
    let valid = true;
    for (let i = 0; i < rowGroups.length; i += 1) {
      const withFooter = i === rowGroups.length - 1;
      if (!fits(i, partCount, rowGroups[i], withFooter)) {
        valid = false;
        const group = rowGroups[i];
        if (withFooter && group.length > 1) {
          const tail = group.pop();
          rowGroups.push([tail]);
        } else if (withFooter && group.length <= 1) {
          rowGroups.push([]);
        } else if (group.length > 1) {
          const mid = Math.ceil(group.length / 2);
          rowGroups.splice(i, 1, group.slice(0, mid), group.slice(mid));
        } else {
          rowGroups.splice(i + 1, 0, []);
        }
        break;
      }
    }
    if (valid) {
      break;
    }
  }

  const partCount = rowGroups.length;
  return rowGroups.map((rowSlice, partIndex) =>
    buildMeta(
      partIndex,
      partCount,
      rowSlice,
      partIndex === rowGroups.length - 1,
    ),
  );
}

function ensureSupabaseOrigin() {
  if (supabaseOrigin != null) {
    return supabaseOrigin;
  }
  const raw = supabaseUrlOverride || process.env.SUPABASE_URL;
  if (!raw) {
    supabaseOrigin = null;
    return null;
  }
  try {
    supabaseOrigin = new URL(raw).origin;
  } catch (_e) {
    supabaseOrigin = null;
  }
  return supabaseOrigin;
}

function currentBucketStart(nowMs, bucketMs) {
  return Math.floor(nowMs / bucketMs) * bucketMs;
}

function bucketKey(bucketStart, job, endpoint, method, op) {
  const base = `${bucketStart}|${job}|${method}|${endpoint}`;
  if (granularEnabled() && op) {
    return `${base}|${op}`;
  }
  return base;
}

function parseBucketKey(key) {
  const parts = key.split('|');
  const bucketStart = parseInt(parts[0], 10);
  const job = parts[1] || 'unknown';
  const method = parts[2] || 'GET';
  if (parts.length >= 5 && granularEnabled()) {
    const op = parts[parts.length - 1];
    const endpoint = parts.slice(3, -1).join('|') || 'unknown';
    return { bucketStart, job, method, endpoint, op };
  }
  const endpoint = parts.slice(3).join('|') || 'unknown';
  return { bucketStart, job, method, endpoint, op: null };
}

function granularKey(bucketStart, job, op) {
  return `app|${bucketStart}|${job}|${op}`;
}

function createEmptyGranularRow() {
  return {
    invocations: 0,
    errors: 0,
    duration_ms_sum: 0,
    duration_ms_max: 0,
    rows_returned_sum: 0,
    cz_ids_requested_sum: 0,
    rows_sent_sum: 0,
    rpc_applied_sum: 0,
    rpc_skipped_sum: 0,
    enqueued_sum: 0,
    candidates_sum: 0,
  };
}

function createEmptyJobRuntimeRow() {
  return {
    runs: 0,
    duration_ms_sum: 0,
    duration_ms_max: 0,
    heap_used_delta_max_bytes: 0,
  };
}

function createEmptyRow() {
  return {
    requests: 0,
    duration_ms_sum: 0,
    duration_ms_max: 0,
    status: {},
    wire_req_cl_bytes: 0,
    wire_req_cl_count: 0,
    req_body_decoded_bytes: 0,
    req_body_decoded_count: 0,
    req_unmeasured_count: 0,
    wire_res_cl_bytes: 0,
    wire_res_cl_count: 0,
    res_decoded_bytes: 0,
    res_decoded_count: 0,
    res_unmeasured_count: 0,
  };
}

function parseContentLength(headers) {
  if (!headers || typeof headers.get !== 'function') {
    return null;
  }
  const raw = headers.get('content-length');
  if (raw == null || raw === '') {
    return null;
  }
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function measureRequestBody(init) {
  if (!init || init.body == null) {
    return { decoded: 0, measured: false };
  }
  const body = init.body;
  if (typeof body === 'string') {
    return { decoded: Buffer.byteLength(body, 'utf8'), measured: true };
  }
  if (Buffer.isBuffer(body)) {
    return { decoded: body.length, measured: true };
  }
  if (body instanceof Uint8Array) {
    return { decoded: body.byteLength, measured: true };
  }
  if (body instanceof ArrayBuffer) {
    return { decoded: body.byteLength, measured: true };
  }
  return { decoded: 0, measured: false };
}

/**
 * Normalize Supabase REST/RPC path — no query string, no secrets.
 * @param {string} requestUrl
 * @param {string} method
 */
function normalizeSupabaseEndpoint(requestUrl, method) {
  let pathname = '/';
  try {
    pathname = new URL(requestUrl).pathname || '/';
  } catch (_e) {
    return `${method} unknown`;
  }

  const rpcPrefix = '/rest/v1/rpc/';
  if (pathname.startsWith(rpcPrefix)) {
    const rpc = pathname.slice(rpcPrefix.length).split('/')[0] || 'unknown';
    return `POST /rpc/${rpc}`;
  }

  const restPrefix = '/rest/v1/';
  if (pathname.startsWith(restPrefix)) {
    const rest = pathname.slice(restPrefix.length);
    const table = rest.split('/')[0] || 'unknown';
    return `${method} /rest/v1/${table}`;
  }

  if (pathname.startsWith('/auth/v1/')) {
    const seg = pathname.slice('/auth/v1/'.length).split('/')[0] || 'unknown';
    return `${method} /auth/v1/${seg}`;
  }

  if (pathname.startsWith('/storage/v1/')) {
    const seg = pathname.slice('/storage/v1/'.length).split('/')[0] || 'unknown';
    return `${method} /storage/v1/${seg}`;
  }

  const top = pathname.split('/').filter(Boolean)[0] || 'root';
  return `${method} /*/${top}`;
}

function resolveJob() {
  const fromContext = getSupabaseTrafficJob();
  if (fromContext) {
    return fromContext;
  }
  return 'unknown';
}

function getOrCreateRow(bucketStart, job, endpoint, method, op) {
  const { maxKeys } = getConfig();
  const key = bucketKey(bucketStart, job, endpoint, method, op);
  let row = buckets.get(key);
  if (row) {
    return row;
  }
  if (buckets.size >= maxKeys) {
    const fallbackKey = bucketKey(bucketStart, job, '__other__', method, op);
    row = buckets.get(fallbackKey);
    if (row) {
      return row;
    }
    if (buckets.size >= maxKeys) {
      row = createEmptyRow();
      buckets.set(fallbackKey, row);
      return row;
    }
  }
  row = createEmptyRow();
  buckets.set(key, row);
  return row;
}

/**
 * @param {object} sample
 */
function recordSample(sample) {
  if (!instrumentationActive()) {
    return;
  }
  try {
    const { bucketMs } = getConfig();
    const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
    const job = sample.job || 'unknown';
    const endpoint = sample.endpoint || 'unknown';
    const method = sample.method || 'GET';
    const op = sample.op || null;
    const row = getOrCreateRow(bucketStart, job, endpoint, method, op);
    const coverage = getCoverageForBucketStart(bucketStart);

    coverage.fetch_invocations += 1;
    coverage.supabase_host_matched += 1;
    coverage.record_samples += 1;

    row.requests += 1;
    const duration = sample.durationMs || 0;
    row.duration_ms_sum += duration;
    if (duration > row.duration_ms_max) {
      row.duration_ms_max = duration;
    }
    const statusKey = String(sample.status == null ? 0 : sample.status);
    row.status[statusKey] = (row.status[statusKey] || 0) + 1;

    if (sample.wireReqClBytes != null) {
      row.wire_req_cl_bytes += sample.wireReqClBytes;
      row.wire_req_cl_count += 1;
      coverage.req_wire_cl_present += 1;
    }
    if (sample.reqBodyDecodedBytes != null && sample.reqBodyDecodedMeasured) {
      row.req_body_decoded_bytes += sample.reqBodyDecodedBytes;
      row.req_body_decoded_count += 1;
      coverage.req_body_decoded_measured += 1;
    }
    if (sample.reqUnmeasured) {
      row.req_unmeasured_count += 1;
      coverage.req_unmeasured += 1;
    }

    if (sample.wireResClBytes != null) {
      row.wire_res_cl_bytes += sample.wireResClBytes;
      row.wire_res_cl_count += 1;
      coverage.res_wire_cl_present += 1;
    }
    if (sample.resDecodedBytes != null && sample.resDecodedMeasured) {
      row.res_decoded_bytes += sample.resDecodedBytes;
      row.res_decoded_count += 1;
      coverage.res_measured_via_stream += 1;
    }
    if (sample.resUnmeasured) {
      row.res_unmeasured_count += 1;
      coverage.res_unmeasured += 1;
    }
    if (sample.responseNoBody) {
      coverage.responses_no_body += 1;
    }
  } catch (err) {
    try {
      const { bucketMs } = getConfig();
      const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
      getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
    } catch (_inner) {
      /* */
    }
    try {
      logger.warn('supabase_traffic_metrics record failed', {
        error: err && err.message ? err.message : 'unknown',
      });
    } catch (_logErr) {
      /* fail-open */
    }
  }
}

/**
 * @param {object} sample
 */
function recordGranularOp(sample) {
  if (!granularEnabled()) {
    return;
  }
  try {
    const { bucketMs } = getConfig();
    const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
    const job = sample.job || 'unknown';
    const op = sample.op || '__unknown__';
    const key = granularKey(bucketStart, job, op);
    let row = granularBuckets.get(key);
    if (!row) {
      row = createEmptyGranularRow();
      granularBuckets.set(key, row);
    }
    row.invocations += 1;
    if (sample.outcome === 'error') {
      row.errors += 1;
    }
    const duration = sample.durationMs || 0;
    row.duration_ms_sum += duration;
    if (duration > row.duration_ms_max) {
      row.duration_ms_max = duration;
    }
    const counters = sample.counters || {};
    if (counters.rows_returned != null) {
      row.rows_returned_sum += Number(counters.rows_returned) || 0;
    }
    if (counters.cz_ids_requested != null) {
      row.cz_ids_requested_sum += Number(counters.cz_ids_requested) || 0;
    }
    if (counters.rows_sent != null) {
      row.rows_sent_sum += Number(counters.rows_sent) || 0;
    }
    if (counters.rpc_applied != null) {
      row.rpc_applied_sum += Number(counters.rpc_applied) || 0;
    }
    if (counters.rpc_skipped != null) {
      row.rpc_skipped_sum += Number(counters.rpc_skipped) || 0;
    }
    if (counters.enqueued != null) {
      row.enqueued_sum += Number(counters.enqueued) || 0;
    }
    if (counters.candidates != null) {
      row.candidates_sum += Number(counters.candidates) || 0;
    }
  } catch (_err) {
    const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
    getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
  }
}

/**
 * @param {object} sample
 */
function recordJobRuntime(sample) {
  if (!granularEnabled()) {
    return;
  }
  try {
    const { bucketMs } = getConfig();
    const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
    const job = sample.job || 'unknown';
    const key = `rt|${bucketStart}|${job}`;
    let row = jobRuntimeBuckets.get(key);
    if (!row) {
      row = createEmptyJobRuntimeRow();
      jobRuntimeBuckets.set(key, row);
    }
    row.runs += 1;
    const duration = sample.durationMs || 0;
    row.duration_ms_sum += duration;
    if (duration > row.duration_ms_max) {
      row.duration_ms_max = duration;
    }
  } catch (_err) {
    const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
    getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
  }
}

/**
 * Record heap delta max for a job runtime window row.
 * @param {object} sample
 */
function recordJobRuntimeHeap(sample) {
  if (!granularEnabled()) {
    return;
  }
  try {
    const { bucketMs } = getConfig();
    const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
    const job = sample.job || 'unknown';
    const key = `rt|${bucketStart}|${job}`;
    let row = jobRuntimeBuckets.get(key);
    if (!row) {
      row = createEmptyJobRuntimeRow();
      jobRuntimeBuckets.set(key, row);
    }
    const delta = Number(sample.heapUsedDeltaBytes) || 0;
    if (delta > row.heap_used_delta_max_bytes) {
      row.heap_used_delta_max_bytes = delta;
    }
  } catch (_err) {
    /* fail-open */
  }
}

function collectGranularOpsForBucket(bucketStart) {
  const out = [];
  for (const [key, row] of granularBuckets.entries()) {
    if (!key.startsWith(`app|${bucketStart}|`)) {
      continue;
    }
    const parts = key.split('|');
    const job = parts[2] || 'unknown';
    const op = parts.slice(3).join('|') || '__unknown__';
    out.push({ job, op, ...row });
    granularBuckets.delete(key);
  }
  return out;
}

function collectJobRuntimeForBucket(bucketStart) {
  const out = [];
  for (const [key, row] of jobRuntimeBuckets.entries()) {
    if (!key.startsWith(`rt|${bucketStart}|`)) {
      continue;
    }
    const job = key.split('|')[2] || 'unknown';
    out.push({ job, ...row });
    jobRuntimeBuckets.delete(key);
  }
  return out;
}

function noteMissingWindowsBeforeFlush(bucketStart, bucketMs) {
  if (lastFlushedBucketStart == null) {
    return;
  }
  if (bucketStart <= lastFlushedBucketStart) {
    return;
  }
  let cursor = lastFlushedBucketStart + bucketMs;
  while (cursor < bucketStart) {
    try {
      logger.info('supabase_traffic_window_missing', {
        window_id: `stw_${cursor}`,
        window_start: new Date(cursor).toISOString(),
        window_end: new Date(cursor + bucketMs).toISOString(),
        process_boot_id: PROCESS_BOOT_ID,
        reason: 'no_flush_data',
      });
    } catch (_e) {
      /* fail-open */
    }
    cursor += bucketMs;
  }
}

function flushBucket(bucketStart, bucketMs) {
  noteMissingWindowsBeforeFlush(bucketStart, bucketMs);

  const rows = [];
  for (const [key, row] of buckets.entries()) {
    const parsed = parseBucketKey(key);
    if (parsed.bucketStart !== bucketStart) {
      continue;
    }
    const entry = {
      job: parsed.job,
      method: parsed.method,
      endpoint: parsed.endpoint,
      ...row,
    };
    if (parsed.op) {
      entry.op = parsed.op;
    }
    rows.push(entry);
    buckets.delete(key);
  }

  const granularOps = collectGranularOpsForBucket(bucketStart);
  const jobRuntime = collectJobRuntimeForBucket(bucketStart);

  const storedCoverage = coverageByBucket.get(bucketStart);
  const coverage = storedCoverage
    ? { ...storedCoverage }
    : createEmptyCoverage();
  coverageByBucket.delete(bucketStart);

  if (rows.length === 0 && granularOps.length === 0 && jobRuntime.length === 0) {
    shadowFingerprints.logShadowFlush(bucketStart);
    lastFlushedBucketStart = bucketStart;
    return;
  }

  const matched = coverage.record_samples || 0;
  const unmeasured = coverage.res_unmeasured || 0;
  coverage.effective_measurement_ratio =
    matched > 0
      ? Number(((matched - unmeasured) / matched).toFixed(4))
      : null;
  coverage.effective_stream_decode_ratio =
    matched > 0
      ? Number((coverage.res_measured_via_stream / matched).toFixed(4))
      : null;
  coverage.requests_totals_mismatch =
    matched > 0
      ? Number(
          (
            Math.abs(matched - buildWindowTotals(rows).requests) / matched
          ).toFixed(4),
        )
      : null;

  const windowStart = new Date(bucketStart).toISOString();
  const windowEnd = new Date(bucketStart + bucketMs).toISOString();
  const windowId = `stw_${bucketStart}`;
  const totals = buildWindowTotals(rows);
  const { logPartBytes } = getConfig();

  const metas = packWindowRowsIntoLogParts({
    window_id: windowId,
    window_start: windowStart,
    window_end: windowEnd,
    rows,
    totals,
    instrumentation_coverage: coverage,
    byteLimit: logPartBytes,
    process_boot_id: PROCESS_BOOT_ID,
    granular_ops: granularOps,
    job_runtime: jobRuntime,
  });

  if (metricsLogEnabled() || granularEnabled()) {
    for (const meta of metas) {
      logger.info(LOG_MESSAGE, meta);
    }
  }

  shadowFingerprints.logShadowFlush(bucketStart);
  lastFlushedBucketStart = bucketStart;
}

function flushReadyBuckets(nowMs) {
  if (!instrumentationActive() && !shadowFingerprintsEnabled()) {
    return;
  }
  const { bucketMs } = getConfig();
  const current = currentBucketStart(nowMs, bucketMs);
  const toFlush = new Set();
  for (const key of buckets.keys()) {
    const start = parseInt(key.split('|')[0], 10);
    if (Number.isFinite(start) && start < current) {
      toFlush.add(start);
    }
  }
  for (const key of granularBuckets.keys()) {
    const parts = key.split('|');
    const start = parseInt(parts[1], 10);
    if (Number.isFinite(start) && start < current) {
      toFlush.add(start);
    }
  }
  for (const key of jobRuntimeBuckets.keys()) {
    const start = parseInt(key.split('|')[1], 10);
    if (Number.isFinite(start) && start < current) {
      toFlush.add(start);
    }
  }
  for (const bucketStart of coverageByBucket.keys()) {
    if (bucketStart < current) {
      toFlush.add(bucketStart);
    }
  }
  for (const bucketStart of toFlush) {
    flushBucket(bucketStart, bucketMs);
  }
}

function shadowFingerprintsEnabled() {
  return process.env.CZ_FUNNEL_SHADOW_FINGERPRINTS_ENABLED === 'true';
}

function startFlushTimer() {
  if (
    (!instrumentationActive() && !shadowFingerprintsEnabled()) ||
    flushTimer != null
  ) {
    return;
  }
  const { bucketMs } = getConfig();
  flushTimer = setInterval(() => {
    try {
      flushReadyBuckets(Date.now());
    } catch (err) {
      const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
      getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
      try {
        logger.warn('supabase_traffic_metrics flush failed', {
          error: err && err.message ? err.message : 'unknown',
        });
      } catch (_e) {
        /* fail-open */
      }
    }
  }, bucketMs);
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

function wrapResponseBodyForCounting(body, onDone) {
  if (body == null) {
    onDone({ decoded: 0, measured: false, noBody: true });
    return null;
  }

  if (typeof body.getReader !== 'function') {
    return body;
  }

  let decoded = 0;
  let finished = false;
  const reader = body.getReader();

  function finish(result) {
    if (finished) {
      return;
    }
    finished = true;
    onDone(result);
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          finish({ decoded, measured: true, noBody: false });
          return;
        }
        if (value && value.byteLength) {
          decoded += value.byteLength;
        }
        controller.enqueue(value);
      } catch (err) {
        try {
          controller.error(err);
        } catch (_e) {
          /* */
        }
        finish({ decoded, measured: decoded > 0, noBody: false, error: true });
      }
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
      finish({ decoded, measured: decoded > 0, noBody: false, cancelled: true });
    },
  });
}

/**
 * @param {typeof fetch} baseFetch
 */
function createInstrumentedFetch(baseFetch) {
  const underlying =
    typeof baseFetch === 'function' ? baseFetch.bind(globalThis) : fetch;

  return async function instrumentedFetch(input, init) {
    if (!instrumentationActive()) {
      return underlying(input, init);
    }

    let requestUrl = '';
    let method = (init && init.method) || 'GET';
    try {
      if (typeof input === 'string' || input instanceof URL) {
        requestUrl = String(input);
      } else if (input && input.url) {
        requestUrl = input.url;
        if (!init || !init.method) {
          method = input.method || method;
        }
      }
    } catch (_e) {
      return underlying(input, init);
    }

    const origin = ensureSupabaseOrigin();
    let isSupabase = false;
    if (origin) {
      try {
        isSupabase = new URL(requestUrl).origin === origin;
      } catch (_e) {
        isSupabase = false;
      }
    }

    if (!isSupabase) {
      return underlying(input, init);
    }

    const started = performance.now();
    let job = 'unknown';
    let endpoint = 'unknown';
    let op = null;
    try {
      job = resolveJob();
      endpoint = normalizeSupabaseEndpoint(requestUrl, method.toUpperCase());
      op = getSupabaseTrafficOperation();
    } catch (_metaErr) {
      const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
      getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
    }

    const reqHeaders = (init && init.headers) || (input && input.headers);
    let wireReqClBytes = null;
    let reqBodyInfo = { decoded: 0, measured: false };
    let reqUnmeasured = false;
    try {
      wireReqClBytes = parseContentLength(reqHeaders);
      reqBodyInfo = measureRequestBody(init);
      reqUnmeasured = !reqBodyInfo.measured && init && init.body != null;
    } catch (_reqMetaErr) {
      const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
      getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
    }

    let response;
    try {
      response = await underlying(input, init);
    } catch (err) {
      try {
        const durationMs = performance.now() - started;
        recordSample({
          job,
          endpoint,
          method: method.toUpperCase(),
          op,
          status: 0,
          durationMs,
          endedAtMs: Date.now(),
          wireReqClBytes,
          reqBodyDecodedBytes: reqBodyInfo.measured ? reqBodyInfo.decoded : null,
          reqBodyDecodedMeasured: reqBodyInfo.measured,
          reqUnmeasured,
          wireResClBytes: null,
          resDecodedBytes: null,
          resDecodedMeasured: false,
          resUnmeasured: true,
          responseNoBody: true,
        });
      } catch (_recErr) {
        const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
        getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
      }
      throw err;
    }

    try {
      const wireResClBytes = parseContentLength(response.headers);
      const upperMethod = method.toUpperCase();

      const finalize = (streamResult) => {
        try {
          const endedAtMs = Date.now();
          const durationMs = performance.now() - started;
          const resDecodedMeasured = Boolean(streamResult && streamResult.measured);
          const resUnmeasured =
            !streamResult ||
            (!streamResult.measured &&
              wireResClBytes == null &&
              !streamResult.noBody);

          recordSample({
            job,
            endpoint,
            method: upperMethod,
            op,
            status: response.status,
            durationMs,
            endedAtMs,
            wireReqClBytes,
            reqBodyDecodedBytes: reqBodyInfo.measured ? reqBodyInfo.decoded : null,
            reqBodyDecodedMeasured: reqBodyInfo.measured,
            reqUnmeasured,
            wireResClBytes,
            resDecodedBytes: resDecodedMeasured ? streamResult.decoded : null,
            resDecodedMeasured,
            resUnmeasured,
            responseNoBody: Boolean(streamResult && streamResult.noBody),
          });
        } catch (_finalizeErr) {
          const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
          getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
        }
      };

      if (response.body == null) {
        finalize({ decoded: 0, measured: false, noBody: true });
        return response;
      }

      if (typeof response.body.getReader !== 'function') {
        finalize({
          decoded: 0,
          measured: false,
          unmeasured: true,
          noBody: false,
        });
        return response;
      }

      const wrappedBody = wrapResponseBodyForCounting(response.body, finalize);
      if (wrappedBody == null) {
        finalize({ decoded: 0, measured: false, noBody: true });
        return response;
      }

      return new Response(wrappedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (_instrErr) {
      const bucketStart = currentBucketStart(Date.now(), getConfig().bucketMs);
      getCoverageForBucketStart(bucketStart).instrumentation_errors += 1;
      return response;
    }
  };
}

function resetForTests(options) {
  buckets = new Map();
  coverageByBucket = new Map();
  granularBuckets = new Map();
  jobRuntimeBuckets = new Map();
  lastFlushedBucketStart = null;
  enabled = Boolean(options && options.enabled);
  if (options && options.supabaseOrigin != null) {
    supabaseOrigin = options.supabaseOrigin;
    supabaseUrlOverride = options.supabaseOrigin;
  } else {
    supabaseOrigin = null;
    supabaseUrlOverride = null;
  }
}

function setEnabledForTests(value) {
  enabled = Boolean(value);
}

function flushNowForTests(nowMs) {
  const { bucketMs } = getConfig();
  const now = nowMs != null ? nowMs : Date.now();
  flushReadyBuckets(now + bucketMs);
  const current = currentBucketStart(now, bucketMs);
  flushBucket(current, bucketMs);
}

function getCoverageForTests() {
  const merged = createEmptyCoverage();
  for (const cov of coverageByBucket.values()) {
    for (const key of Object.keys(merged)) {
      merged[key] += cov[key] || 0;
    }
  }
  return { ...merged, bucketCount: buckets.size };
}

function getBucketsForTests() {
  return buckets;
}

module.exports = {
  createInstrumentedFetch,
  startFlushTimer,
  normalizeSupabaseEndpoint,
  resetForTests,
  setEnabledForTests,
  flushNowForTests,
  getCoverageForTests,
  getBucketsForTests,
  recordSample,
  recordGranularOp,
  recordJobRuntime,
  recordJobRuntimeHeap,
  packWindowRowsIntoLogParts,
  serializedLoggerLineBytes,
  getLogPartByteLimit,
  buildWindowTotals,
  instrumentationActive,
  metricsLogEnabled,
  granularEnabled,
  LOG_MESSAGE,
  PROCESS_BOOT_ID,
};