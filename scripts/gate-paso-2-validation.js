'use strict';

/**
 * Gate Paso 2 — instrumentation/shadow (no network).
 * node scripts/gate-paso-2-validation.js
 */

const assert = require('assert');
const crypto = require('crypto');

process.env.SUPABASE_TRAFFIC_METRICS_ENABLED = 'true';
process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED = 'true';
process.env.CZ_FUNNEL_SHADOW_FINGERPRINTS_ENABLED = 'true';

const {
  createInstrumentedFetch,
  resetForTests,
  setEnabledForTests,
  flushNowForTests,
  getCoverageForTests,
  getBucketsForTests,
  packWindowRowsIntoLogParts,
  serializedLoggerLineBytes,
  buildWindowTotals,
  recordSample,
  LOG_MESSAGE,
} = require('../src/lib/supabaseTrafficMetrics');
const {
  runWithSupabaseTrafficJob,
} = require('../src/lib/supabaseTrafficJobContext');
const {
  runWithSupabaseTrafficOperation,
} = require('../src/lib/supabaseTrafficOperationContext');
const shadow = require('../src/lib/czFunnelShadowFingerprints');

const SUPABASE_ORIGIN = 'https://example.supabase.co';
const BASE = `${SUPABASE_ORIGIN}/rest/v1/cz_funnel_solicitudes`;
const BUCKET_MS = 900_000;

function jsonResponse(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = new Headers({
    'content-length': String(Buffer.byteLength(text, 'utf8')),
  });
  return new Response(text, { status: 200, headers });
}

async function drain(response) {
  if (!response.body) return 0;
  const reader = response.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) total += value.byteLength;
  }
  return total;
}

async function main() {
  // ALS isolation under concurrency
  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const fetch = createInstrumentedFetch(async () => jsonResponse([{ id: 1 }]));
    const workers = [];
    for (let i = 0; i < 24; i += 1) {
      const job =
        i % 2 === 0 ? 'cz_funnel_data_sync' : 'cz_funnel_solicitudes_tip_sync';
      const op = i % 3 === 0 ? 'A_loadExistingJtByCzId' : 'B_loadExistingParentCzIds';
      workers.push(
        runWithSupabaseTrafficJob(job, () =>
          runWithSupabaseTrafficOperation(op, async () => {
            const res = await fetch(BASE);
            await drain(res);
          }),
        ),
      );
    }
    await Promise.all(workers);
    let byJobOp = 0;
    for (const key of getBucketsForTests().keys()) {
      if (key.indexOf('A_loadExistingJtByCzId') >= 0) byJobOp += 1;
      if (key.indexOf('B_loadExistingParentCzIds') >= 0) byJobOp += 1;
    }
    assert.ok(byJobOp >= 2, 'expected distinct ALS op attribution');
  }

  // Coverage per window + request straddling bucket boundary
  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const bucketStart = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
    const endedAtPrev = bucketStart - 1;
    const endedAtCurr = bucketStart + 1000;
    recordSample({
      job: 'cz_funnel_data_sync',
      endpoint: 'GET /rest/v1/cz_funnel_solicitudes',
      method: 'GET',
      status: 200,
      durationMs: 1,
      endedAtMs: endedAtPrev,
      wireReqClBytes: null,
      reqBodyDecodedBytes: null,
      reqBodyDecodedMeasured: false,
      reqUnmeasured: false,
      wireResClBytes: 10,
      resDecodedBytes: 10,
      resDecodedMeasured: true,
      resUnmeasured: false,
      responseNoBody: false,
    });
    recordSample({
      job: 'cz_funnel_data_sync',
      endpoint: 'GET /rest/v1/cz_funnel_solicitudes',
      method: 'GET',
      status: 200,
      durationMs: 2,
      endedAtMs: endedAtCurr,
      wireReqClBytes: null,
      reqBodyDecodedBytes: null,
      reqBodyDecodedMeasured: false,
      reqUnmeasured: false,
      wireResClBytes: 20,
      resDecodedBytes: 20,
      resDecodedMeasured: true,
      resUnmeasured: false,
      responseNoBody: false,
    });
    let keys = [...getBucketsForTests().keys()].map(function (k) {
      return parseInt(k.split('|')[0], 10);
    });
    const unique = new Set(keys);
    assert.ok(unique.size >= 2, 'samples must land in distinct bucket windows');
    flushNowForTests(endedAtCurr + BUCKET_MS);
    const cov = getCoverageForTests();
    assert.strictEqual(cov.record_samples, 0);
  }

  // Reconstruct fragmented window + 8192 byte limit
  {
    const sampleRow = (i) => ({
      job: 'cz_funnel_data_sync',
      method: 'GET',
      endpoint: `GET /rest/v1/t_${i}`,
      op: 'A_loadExistingJtByCzId',
      requests: 3,
      duration_ms_sum: 30,
      duration_ms_max: 10,
      status: { '200': 3 },
      wire_req_cl_bytes: 0,
      wire_req_cl_count: 0,
      req_body_decoded_bytes: 0,
      req_body_decoded_count: 0,
      req_unmeasured_count: 0,
      wire_res_cl_bytes: 500,
      wire_res_cl_count: 1,
      res_decoded_bytes: 800,
      res_decoded_count: 1,
      res_unmeasured_count: 0,
    });
    const rows = Array.from({ length: 120 }, (_, i) => sampleRow(i));
    const totals = buildWindowTotals(rows);
    const metas = packWindowRowsIntoLogParts({
      window_id: 'stw_gate',
      window_start: '2026-01-01T00:00:00.000Z',
      window_end: '2026-01-01T00:15:00.000Z',
      rows,
      totals,
      instrumentation_coverage: {
        record_samples: totals.requests,
        supabase_host_matched: totals.requests,
        res_measured_via_stream: totals.requests,
        res_unmeasured: 0,
        instrumentation_errors: 0,
      },
      byteLimit: 8192,
      process_boot_id: crypto.randomUUID(),
      granular_ops: [
        {
          job: 'cz_funnel_data_sync',
          op: 'A_loadExistingJtByCzId',
          invocations: 9,
          duration_ms_sum: 90,
        },
      ],
      job_runtime: [{ job: 'cz_funnel_data_sync', runs: 1, duration_ms_sum: 1000 }],
    });
    assert.ok(metas.length > 1);
    const rebuilt = [];
    for (const meta of metas) {
      const line = JSON.stringify({
        level: 'info',
        message: LOG_MESSAGE,
        meta,
      });
      assert.ok(Buffer.byteLength(line, 'utf8') <= 8192);
      rebuilt.push(...meta.rows);
    }
    assert.strictEqual(rebuilt.length, rows.length);
  }

  // Shadow: no individual hashes / no PII fields in aggregated log meta
  {
    shadow.resetForTests({ enabled: true });
    shadow.setEnabledForTests(true);
    const incoming = new Map([
      [
        99,
        {
          cz_id: 99,
          nombre: 'SECRET_NAME',
          email: 'user@example.com',
          celular: '099123456',
        },
      ],
    ]);
    runWithSupabaseTrafficJob('cz_funnel_data_sync', function () {
      shadow.observeSolicitudesPage({
        incomingByCzId: incoming,
        mergedByCzId: incoming,
        histByCzId: new Map([[99, []]]),
      });
    });
    const bucket = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
    const meta = shadow.flushShadowBucket(bucket);
    assert.ok(meta);
    const blob = JSON.stringify(meta);
    assert.strictEqual(blob.indexOf('SECRET_NAME'), -1);
    assert.strictEqual(blob.indexOf('user@example.com'), -1);
    assert.strictEqual(blob.indexOf('sha256'), -1);
    assert.ok(!meta.classifications.hash, 'no per-row hash fields');
  }

  // Fail-open: broken finalize path must not throw to caller
  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    assert.doesNotThrow(() => {
      recordSample({
        job: 'x',
        endpoint: 'GET /rest/v1/t',
        method: 'GET',
        status: 200,
        durationMs: 1,
        endedAtMs: Date.now(),
      });
    });
  }

  console.log('gate-paso-2-validation: all passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});