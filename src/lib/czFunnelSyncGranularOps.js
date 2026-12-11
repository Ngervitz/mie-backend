'use strict';

const { performance } = require('perf_hooks');
const { getSupabaseTrafficJob } = require('./supabaseTrafficJobContext');
const { runWithSupabaseTrafficOperation } = require('./supabaseTrafficOperationContext');
const {
  recordGranularOp,
  recordJobRuntime,
  recordJobRuntimeHeap,
} = require('./supabaseTrafficMetrics');

const OPS = {
  A_loadExistingJtByCzId: 'A_loadExistingJtByCzId',
  B_loadExistingParentCzIds: 'B_loadExistingParentCzIds',
  C_loadPersistedEstado8: 'C_loadPersistedEstado8',
  D_resolveBasesForCandidates: 'D_resolveBasesForCandidates',
  E_processCdvEstado8ElmQueue: 'E_processCdvEstado8ElmQueue',
  F_guarded_upsert_solicitudes: 'F_guarded_upsert_solicitudes',
  G_upsert_historico: 'G_upsert_historico',
  H_enqueue_cdv_estado8: 'H_enqueue_cdv_estado8',
};

function isGranularEnabled() {
  return process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED === 'true';
}

/**
 * @param {string} opId
 * @param {() => Promise<T>} fn
 * @param {(result: T) => object} [countersFromResult]
 * @returns {Promise<T>}
 * @template T
 */
async function withGranularOperation(opId, fn, countersFromResult) {
  if (!isGranularEnabled()) {
    return fn();
  }
  const job = getSupabaseTrafficJob() || 'unknown';
  const started = performance.now();
  return runWithSupabaseTrafficOperation(opId, async () => {
    try {
      const result = await fn();
      const counters =
        typeof countersFromResult === 'function' ? countersFromResult(result) : {};
      recordGranularOp({
        op: opId,
        job,
        durationMs: performance.now() - started,
        endedAtMs: Date.now(),
        outcome: 'ok',
        counters,
      });
      return result;
    } catch (err) {
      recordGranularOp({
        op: opId,
        job,
        durationMs: performance.now() - started,
        endedAtMs: Date.now(),
        outcome: 'error',
        counters: {},
      });
      throw err;
    }
  });
}

/**
 * @param {string} jobId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
async function withJobRuntime(jobId, fn) {
  if (!isGranularEnabled()) {
    return fn();
  }
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  try {
    return await fn();
  } finally {
    const endedAtMs = Date.now();
    recordJobRuntime({
      job: jobId,
      durationMs: performance.now() - started,
      endedAtMs,
    });
    recordJobRuntimeHeap({
      job: jobId,
      heapUsedDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
      endedAtMs,
    });
  }
}

module.exports = {
  OPS,
  withGranularOperation,
  withJobRuntime,
  isGranularEnabled,
};