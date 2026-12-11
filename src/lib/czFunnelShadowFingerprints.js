'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const logger = require('./logger');
const { stableFingerprintSerialize } = require('./stableFingerprintSerialize');
const { getSupabaseTrafficJob } = require('./supabaseTrafficJobContext');

const LOG_MESSAGE = 'cz_funnel_shadow_window';
const DEFAULT_BUCKET_MS = 900_000;

/** @type {Map<number, Buffer>} cz_id -> last incoming fp digest */
const lastIncoming = new Map();
/** @type {Map<number, Buffer>} */
const lastMerged = new Map();
/** @type {Map<number, Buffer>} */
const lastHist = new Map();

/** @type {Map<number, { czId: number, lastSeenMs: number }>} LRU order */
const lruIndex = new Map();

/** @type {Map<number, object>} bucketStart -> counters */
const windowBuckets = new Map();

let enabled = process.env.CZ_FUNNEL_SHADOW_FINGERPRINTS_ENABLED === 'true';

function getMaxEntries() {
  const raw = parseInt(process.env.CZ_SHADOW_FP_MAX_ENTRIES || '25000', 10);
  return Number.isFinite(raw) && raw >= 2 ? raw : 25000;
}

function getBucketMs() {
  const raw = parseInt(
    process.env.SUPABASE_TRAFFIC_METRICS_BUCKET_MS || String(DEFAULT_BUCKET_MS),
    10,
  );
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BUCKET_MS;
}

function currentBucketStart(nowMs) {
  const bucketMs = getBucketMs();
  return Math.floor(nowMs / bucketMs) * bucketMs;
}

function digest(value) {
  const text = stableFingerprintSerialize(value);
  return crypto.createHash('sha256').update(text, 'utf8').digest();
}

function createWindowCounters() {
  return {
    observations: 0,
    incoming_first: 0,
    incoming_unchanged: 0,
    incoming_changed: 0,
    merged_first: 0,
    merged_unchanged: 0,
    merged_changed: 0,
    hist_first: 0,
    hist_unchanged: 0,
    hist_changed: 0,
    potentially_redundant_incoming_merged: 0,
    potentially_redundant_all_three: 0,
    merge_delta_incoming_static: 0,
    evictions: 0,
    instrumentation_errors: 0,
    shadow_cpu_ms: 0,
    by_job: {},
  };
}

function jobCounters(win, job) {
  const key = job || 'unknown';
  if (!win.by_job[key]) {
    win.by_job[key] = {
      observations: 0,
      incoming_changed: 0,
      merged_changed: 0,
      hist_changed: 0,
      potentially_redundant_all_three: 0,
    };
  }
  return win.by_job[key];
}

function touchLru(czId) {
  const now = Date.now();
  lruIndex.set(czId, { czId, lastSeenMs: now });
}

function evictIfNeeded() {
  const max = getMaxEntries();
  while (lruIndex.size > max) {
    let oldestId = null;
    let oldestMs = Infinity;
    for (const [id, meta] of lruIndex.entries()) {
      if (meta.lastSeenMs < oldestMs) {
        oldestMs = meta.lastSeenMs;
        oldestId = id;
      }
    }
    if (oldestId == null) {
      break;
    }
    lruIndex.delete(oldestId);
    lastIncoming.delete(oldestId);
    lastMerged.delete(oldestId);
    lastHist.delete(oldestId);
    const bucket = currentBucketStart(Date.now());
    const win = windowBuckets.get(bucket) || createWindowCounters();
    win.evictions += 1;
    windowBuckets.set(bucket, win);
  }
}

function compareDigest(prev, next) {
  if (!prev) {
    return 'first';
  }
  return prev.equals(next) ? 'unchanged' : 'changed';
}

/**
 * @param {object} params
 * @param {Map<number, object>} params.incomingByCzId mapped pre-merge rows
 * @param {Map<number, object>} params.mergedByCzId post-merge payload rows (incl. hist tip)
 * @param {Map<number, object[]>} params.histByCzId historico rows grouped by parent cz_id
 */
function observeSolicitudesPage(params) {
  if (!enabled) {
    return;
  }
  const cpuStart = performance.now();
  try {
    const job = getSupabaseTrafficJob() || 'unknown';
    const bucket = currentBucketStart(Date.now());
    const win = windowBuckets.get(bucket) || createWindowCounters();
    const jWin = jobCounters(win, job);

    const ids = new Set();
    const p = params || {};
    const incoming = p.incomingByCzId || new Map();
    const merged = p.mergedByCzId || new Map();
    const hist = p.histByCzId || new Map();

    incoming.forEach(function (_v, id) {
      ids.add(Number(id));
    });
    merged.forEach(function (_v, id) {
      ids.add(Number(id));
    });
    hist.forEach(function (_v, id) {
      ids.add(Number(id));
    });

    for (const rawId of ids) {
      const czId = Number(rawId);
      if (!Number.isFinite(czId)) {
        continue;
      }

      win.observations += 1;
      jWin.observations += 1;

      const incObj = incoming.has(czId) ? incoming.get(czId) : null;
      const merObj = merged.has(czId) ? merged.get(czId) : null;
      const histRows = hist.has(czId) ? hist.get(czId) : [];
      const histSorted = Array.isArray(histRows)
        ? histRows.slice().sort(function (a, b) {
            return Number(a.cz_historico_id) - Number(b.cz_historico_id);
          })
        : [];

      const incDigest = incObj != null ? digest(incObj) : null;
      const merDigest = merObj != null ? digest(merObj) : null;
      const histDigest = digest(histSorted);

      let incState = 'missing';
      let merState = 'missing';
      let histState = 'missing';

      if (incDigest) {
        incState = compareDigest(lastIncoming.get(czId), incDigest);
        if (incState === 'first') {
          win.incoming_first += 1;
        } else if (incState === 'unchanged') {
          win.incoming_unchanged += 1;
        } else {
          win.incoming_changed += 1;
          jWin.incoming_changed += 1;
        }
        lastIncoming.set(czId, incDigest);
      }

      if (merDigest) {
        merState = compareDigest(lastMerged.get(czId), merDigest);
        if (merState === 'first') {
          win.merged_first += 1;
        } else if (merState === 'unchanged') {
          win.merged_unchanged += 1;
        } else {
          win.merged_changed += 1;
          jWin.merged_changed += 1;
        }
        lastMerged.set(czId, merDigest);
      }

      histState = compareDigest(lastHist.get(czId), histDigest);
      if (histState === 'first') {
        win.hist_first += 1;
      } else if (histState === 'unchanged') {
        win.hist_unchanged += 1;
      } else {
        win.hist_changed += 1;
        jWin.hist_changed += 1;
      }
      lastHist.set(czId, histDigest);

      if (incState === 'unchanged' && merState === 'unchanged') {
        win.potentially_redundant_incoming_merged += 1;
      }
      if (
        incState === 'unchanged' &&
        merState === 'unchanged' &&
        histState === 'unchanged'
      ) {
        win.potentially_redundant_all_three += 1;
        jWin.potentially_redundant_all_three += 1;
      }
      if (incState === 'unchanged' && merState === 'changed') {
        win.merge_delta_incoming_static += 1;
      }

      touchLru(czId);
      evictIfNeeded();
    }

    evictIfNeeded();
    win.shadow_cpu_ms += performance.now() - cpuStart;
    windowBuckets.set(bucket, win);
  } catch (_err) {
    const bucket = currentBucketStart(Date.now());
    const win = windowBuckets.get(bucket) || createWindowCounters();
    win.instrumentation_errors += 1;
    windowBuckets.set(bucket, win);
  }
}

/**
 * @param {number} bucketStart
 * @returns {object | null}
 */
function flushShadowBucket(bucketStart) {
  if (!enabled) {
    return null;
  }
  const win = windowBuckets.get(bucketStart);
  if (!win) {
    return null;
  }
  windowBuckets.delete(bucketStart);
  const hasData =
    win.observations > 0 ||
    win.evictions > 0 ||
    win.instrumentation_errors > 0;
  if (!hasData) {
    return null;
  }
  const bucketMs = getBucketMs();
  return {
    window_id: `stw_${bucketStart}`,
    window_start: new Date(bucketStart).toISOString(),
    window_end: new Date(bucketStart + bucketMs).toISOString(),
    shadow_state_entries: lruIndex.size,
    classifications: {
      observations: win.observations,
      incoming_first: win.incoming_first,
      incoming_unchanged: win.incoming_unchanged,
      incoming_changed: win.incoming_changed,
      merged_first: win.merged_first,
      merged_unchanged: win.merged_unchanged,
      merged_changed: win.merged_changed,
      hist_first: win.hist_first,
      hist_unchanged: win.hist_unchanged,
      hist_changed: win.hist_changed,
      potentially_redundant_incoming_merged: win.potentially_redundant_incoming_merged,
      potentially_redundant_all_three: win.potentially_redundant_all_three,
      merge_delta_incoming_static: win.merge_delta_incoming_static,
    },
    by_job: win.by_job,
    evictions: win.evictions,
    instrumentation_errors: win.instrumentation_errors,
    shadow_cpu_ms: Number(win.shadow_cpu_ms.toFixed(2)),
    notes: {
      potentially_redundant:
        'Fingerprint match between consecutive observations only; does not imply an operation may be skipped.',
    },
  };
}

function logShadowFlush(bucketStart) {
  try {
    const meta = flushShadowBucket(bucketStart);
    if (meta) {
      logger.info(LOG_MESSAGE, meta);
    }
  } catch (_e) {
    /* fail-open */
  }
}

function resetForTests(options) {
  lastIncoming.clear();
  lastMerged.clear();
  lastHist.clear();
  lruIndex.clear();
  windowBuckets.clear();
  enabled = Boolean(options && options.enabled);
}

function setEnabledForTests(value) {
  enabled = Boolean(value);
}

function getStateSizeForTests() {
  return lruIndex.size;
}

module.exports = {
  observeSolicitudesPage,
  flushShadowBucket,
  logShadowFlush,
  resetForTests,
  setEnabledForTests,
  getStateSizeForTests,
  LOG_MESSAGE,
};