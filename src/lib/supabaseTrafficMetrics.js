'use strict';

const { URL } = require('url');
const logger = require('./logger');
const {
  getSupabaseTrafficJob,
} = require('./supabaseTrafficJobContext');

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

/** @type {object} */
let windowCoverage = createEmptyCoverage();

let flushTimer = null;
let supabaseOrigin = null;
/** @type {string | null} */
let supabaseUrlOverride = null;
let enabled = process.env.SUPABASE_TRAFFIC_METRICS_ENABLED === 'true';

function createEmptyCoverage() {
  return {
    fetch_invocations: 0,
    supabase_host_matched: 0,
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

function bucketKey(bucketStart, job, endpoint, method) {
  return `${bucketStart}|${job}|${method}|${endpoint}`;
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

function getOrCreateRow(bucketStart, job, endpoint, method) {
  const { maxKeys } = getConfig();
  const key = bucketKey(bucketStart, job, endpoint, method);
  let row = buckets.get(key);
  if (row) {
    return row;
  }
  if (buckets.size >= maxKeys) {
    const fallbackKey = bucketKey(bucketStart, job, '__other__', method);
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
  if (!enabled) {
    return;
  }
  try {
    const { bucketMs } = getConfig();
    const bucketStart = currentBucketStart(sample.endedAtMs || Date.now(), bucketMs);
    const job = sample.job || 'unknown';
    const endpoint = sample.endpoint || 'unknown';
    const method = sample.method || 'GET';
    const row = getOrCreateRow(bucketStart, job, endpoint, method);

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
      windowCoverage.req_wire_cl_present += 1;
    }
    if (sample.reqBodyDecodedBytes != null && sample.reqBodyDecodedMeasured) {
      row.req_body_decoded_bytes += sample.reqBodyDecodedBytes;
      row.req_body_decoded_count += 1;
      windowCoverage.req_body_decoded_measured += 1;
    }
    if (sample.reqUnmeasured) {
      row.req_unmeasured_count += 1;
      windowCoverage.req_unmeasured += 1;
    }

    if (sample.wireResClBytes != null) {
      row.wire_res_cl_bytes += sample.wireResClBytes;
      row.wire_res_cl_count += 1;
      windowCoverage.res_wire_cl_present += 1;
    }
    if (sample.resDecodedBytes != null && sample.resDecodedMeasured) {
      row.res_decoded_bytes += sample.resDecodedBytes;
      row.res_decoded_count += 1;
      windowCoverage.res_measured_via_stream += 1;
    }
    if (sample.resUnmeasured) {
      row.res_unmeasured_count += 1;
      windowCoverage.res_unmeasured += 1;
    }
    if (sample.responseNoBody) {
      windowCoverage.responses_no_body += 1;
    }
  } catch (err) {
    windowCoverage.instrumentation_errors += 1;
    try {
      logger.warn('supabase_traffic_metrics record failed', {
        error: err && err.message ? err.message : 'unknown',
      });
    } catch (_logErr) {
      /* fail-open */
    }
  }
}

function flushBucket(bucketStart, bucketMs) {
  const rows = [];
  for (const [key, row] of buckets.entries()) {
    if (!key.startsWith(`${bucketStart}|`)) {
      continue;
    }
    const parts = key.split('|');
    const job = parts[1] || 'unknown';
    const method = parts[2] || 'GET';
    const endpoint = parts.slice(3).join('|') || 'unknown';
    rows.push({
      job,
      method,
      endpoint,
      ...row,
    });
    buckets.delete(key);
  }

  if (rows.length === 0) {
    return;
  }

  const coverage = { ...windowCoverage };
  const matched = coverage.supabase_host_matched || 0;
  const unmeasured = coverage.res_unmeasured || 0;
  coverage.effective_measurement_ratio =
    matched > 0
      ? Number(((matched - unmeasured) / matched).toFixed(4))
      : null;
  coverage.effective_stream_decode_ratio =
    matched > 0
      ? Number((coverage.res_measured_via_stream / matched).toFixed(4))
      : null;
  windowCoverage = createEmptyCoverage();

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
  });

  for (const meta of metas) {
    logger.info(LOG_MESSAGE, meta);
  }
}

function flushReadyBuckets(nowMs) {
  if (!enabled) {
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
  for (const bucketStart of toFlush) {
    flushBucket(bucketStart, bucketMs);
  }
}

function startFlushTimer() {
  if (!enabled || flushTimer != null) {
    return;
  }
  const { bucketMs } = getConfig();
  flushTimer = setInterval(() => {
    try {
      flushReadyBuckets(Date.now());
    } catch (err) {
      windowCoverage.instrumentation_errors += 1;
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
    windowCoverage.fetch_invocations += 1;
    if (!enabled) {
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

    windowCoverage.supabase_host_matched += 1;

    const started = performance.now();
    let job = 'unknown';
    let endpoint = 'unknown';
    try {
      job = resolveJob();
      endpoint = normalizeSupabaseEndpoint(requestUrl, method.toUpperCase());
    } catch (_metaErr) {
      windowCoverage.instrumentation_errors += 1;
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
      windowCoverage.instrumentation_errors += 1;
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
        windowCoverage.instrumentation_errors += 1;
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
          windowCoverage.instrumentation_errors += 1;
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
      windowCoverage.instrumentation_errors += 1;
      return response;
    }
  };
}

function resetForTests(options) {
  buckets = new Map();
  windowCoverage = createEmptyCoverage();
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
  return { ...windowCoverage, bucketCount: buckets.size };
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
  packWindowRowsIntoLogParts,
  serializedLoggerLineBytes,
  getLogPartByteLimit,
  buildWindowTotals,
  LOG_MESSAGE,
};