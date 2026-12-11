'use strict';

/**
 * node scripts/unit-supabase-traffic-metrics.js
 * No Supabase network; uses mock fetch.
 */

const assert = require('assert');
const {
  createInstrumentedFetch,
  normalizeSupabaseEndpoint,
  resetForTests,
  setEnabledForTests,
  flushNowForTests,
  getCoverageForTests,
  getBucketsForTests,
} = require('../src/lib/supabaseTrafficMetrics');
const {
  runWithSupabaseTrafficJob,
} = require('../src/lib/supabaseTrafficJobContext');
const { jobIdFromJobsPath } = require('../src/lib/supabaseTrafficJobIds');

const SUPABASE_ORIGIN = 'https://example.supabase.co';
const BASE = `${SUPABASE_ORIGIN}/rest/v1/cz_funnel_solicitudes`;

function jsonResponse(body, init) {
  const headers = new Headers(init && init.headers);
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  if (!headers.has('content-length')) {
    headers.set('content-length', String(Buffer.byteLength(text, 'utf8')));
  }
  return new Response(text, {
    status: (init && init.status) || 200,
    headers,
  });
}

function chunkedResponse(chunks, init) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    }),
    {
      status: (init && init.status) || 200,
      headers: init && init.headers,
    },
  );
}

async function readJson(response) {
  return response.json();
}

async function drain(response) {
  if (!response.body) {
    return 0;
  }
  const reader = response.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      total += value.byteLength;
    }
  }
  return total;
}

async function runTests() {
  {
    const ep = normalizeSupabaseEndpoint(
      `${SUPABASE_ORIGIN}/rest/v1/cz_funnel_solicitudes?select=id,ci&apikey=secret`,
      'GET',
    );
    assert.strictEqual(ep, 'GET /rest/v1/cz_funnel_solicitudes');
    const rpc = normalizeSupabaseEndpoint(
      `${SUPABASE_ORIGIN}/rest/v1/rpc/cz_funnel_upsert_solicitudes_guarded`,
      'POST',
    );
    assert.strictEqual(rpc, 'POST /rpc/cz_funnel_upsert_solicitudes_guarded');
  }

  {
    assert.strictEqual(
      jobIdFromJobsPath('/run-cz-data-sync'),
      'cz_funnel_data_sync',
    );
    assert.strictEqual(
      jobIdFromJobsPath('/run-affiliate-attribution'),
      'affiliate_attribution',
    );
    assert.strictEqual(jobIdFromJobsPath('/run-foo-bar'), 'jobs:run_foo_bar');
  }

  {
    resetForTests({ enabled: false, supabaseOrigin: SUPABASE_ORIGIN });
    let calls = 0;
    const base = async function () {
      calls += 1;
      return jsonResponse({ ok: true });
    };
    const fetch = createInstrumentedFetch(base);
    setEnabledForTests(false);
    await fetch(BASE);
    assert.strictEqual(calls, 1);
    assert.strictEqual(getBucketsForTests().size, 0);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    let calls = 0;
    const base = async function (url, init) {
      calls += 1;
      assert.strictEqual(
        String(url).indexOf('apikey='),
        -1,
        'caller URL unchanged',
      );
      return jsonResponse([{ id: 1 }]);
    };
    const fetch = createInstrumentedFetch(base);
    const response = await runWithSupabaseTrafficJob('cz_funnel_data_sync', () =>
      fetch(BASE),
    );
    const data = await readJson(response);
    assert.deepStrictEqual(data, [{ id: 1 }]);
    assert.strictEqual(calls, 1);
    const coverage = getCoverageForTests();
    assert.ok(coverage.supabase_host_matched >= 1);
    assert.ok(coverage.res_measured_via_stream >= 1);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const payload = 'x'.repeat(512 * 1024);
    const base = async function () {
      return chunkedResponse([Buffer.from(payload, 'utf8')], {
        headers: new Headers(),
      });
    };
    const fetch = createInstrumentedFetch(base);
    const memBefore = process.memoryUsage().heapUsed;
    const response = await fetch(BASE);
    const drained = await drain(response);
    assert.strictEqual(drained, Buffer.byteLength(payload, 'utf8'));
    const memAfter = process.memoryUsage().heapUsed;
    const growth = memAfter - memBefore;
    assert.ok(
      growth < drained * 2,
      `heap growth ${growth} should stay well below 2x body ${drained}`,
    );
    assert.ok(getCoverageForTests().res_measured_via_stream >= 1);
    let found = false;
    for (const row of getBucketsForTests().values()) {
      if (row.res_decoded_bytes >= drained) {
        found = true;
      }
    }
    assert.ok(found);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const wireLen = 12;
    const bodyText = '{"a":1,"b":2}';
    const base = async function () {
      const headers = new Headers({
        'content-length': String(wireLen),
      });
      return chunkedResponse([Buffer.from(bodyText, 'utf8')], { headers });
    };
    const fetch = createInstrumentedFetch(base);
    const response = await fetch(BASE);
    await drain(response);
  let row = null;
    for (const value of getBucketsForTests().values()) {
      row = value;
    }
    assert.ok(row, 'expected aggregated row');
    assert.ok(row.wire_res_cl_bytes >= wireLen);
    assert.ok(row.res_decoded_bytes >= Buffer.byteLength(bodyText, 'utf8'));
    assert.ok(row.res_decoded_count >= 1);
    assert.ok(row.wire_res_cl_count >= 1);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const base = async function (url) {
      if (String(url).startsWith(SUPABASE_ORIGIN)) {
        return jsonResponse({ ok: 1 });
      }
      return new Response('other');
    };
    const fetch = createInstrumentedFetch(base);
    await fetch('https://other.example/api');
    flushNowForTests();
    const coverage = getCoverageForTests();
    assert.strictEqual(coverage.supabase_host_matched, 0);
    assert.strictEqual(getBucketsForTests().size, 0);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const base = async function () {
      throw new Error('network down');
    };
    const fetch = createInstrumentedFetch(base);
    await assert.rejects(() => fetch(BASE), /network down/);
    let status0 = 0;
    for (const row of getBucketsForTests().values()) {
      status0 += row.status['0'] || 0;
    }
    assert.ok(status0 >= 1);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const base = async function () {
      return jsonResponse({ n: 1 });
    };
    const fetch = createInstrumentedFetch(base);
    const workers = [];
    for (let i = 0; i < 20; i += 1) {
      const job = i % 2 === 0 ? 'cz_funnel_data_sync' : 'cz_funnel_solicitudes_tip_sync';
      workers.push(
        runWithSupabaseTrafficJob(job, async () => {
          const res = await fetch(BASE);
          await drain(res);
        }),
      );
    }
    await Promise.all(workers);
    let totalRequests = 0;
    for (const row of getBucketsForTests().values()) {
      totalRequests += row.requests;
    }
    assert.strictEqual(totalRequests, 20);
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const { recordSample } = require('../src/lib/supabaseTrafficMetrics');
    assert.doesNotThrow(() => {
      recordSample({
        job: 'x',
        endpoint: 'GET /rest/v1/t',
        method: 'GET',
        status: 200,
        durationMs: 1,
        endedAtMs: Date.now(),
        wireReqClBytes: null,
        reqBodyDecodedBytes: null,
        reqBodyDecodedMeasured: false,
        reqUnmeasured: false,
        wireResClBytes: null,
        resDecodedBytes: 100,
        resDecodedMeasured: true,
        resUnmeasured: false,
        responseNoBody: false,
      });
    });
  }

  {
    const {
      packWindowRowsIntoLogParts,
      serializedLoggerLineBytes,
      LOG_MESSAGE,
      buildWindowTotals,
    } = require('../src/lib/supabaseTrafficMetrics');
    const sampleRow = (i) => ({
      job: i % 2 === 0 ? 'cz_funnel_data_sync' : 'http:GET /rechazados',
      method: 'GET',
      endpoint: `GET /rest/v1/table_${i}`,
      requests: 10 + (i % 7),
      duration_ms_sum: 100 + i,
      duration_ms_max: 20,
      status: { '200': 10 },
      wire_req_cl_bytes: 1000 * i,
      wire_req_cl_count: 1,
      req_body_decoded_bytes: 2000 * i,
      req_body_decoded_count: 1,
      req_unmeasured_count: 0,
      wire_res_cl_bytes: 3000 * i,
      wire_res_cl_count: 1,
      res_decoded_bytes: 4000 * i,
      res_decoded_count: 1,
      res_unmeasured_count: 0,
    });
    const rows = Array.from({ length: 500 }, (_, i) => sampleRow(i));
    const totals = buildWindowTotals(rows);
    const coverage = {
      supabase_host_matched: 5000,
      res_measured_via_stream: 4800,
      res_unmeasured: 10,
      instrumentation_errors: 0,
      effective_measurement_ratio: 0.998,
      effective_stream_decode_ratio: 0.96,
    };
    const metas = packWindowRowsIntoLogParts({
      window_id: 'stw_test_500',
      window_start: '2026-01-01T00:00:00.000Z',
      window_end: '2026-01-01T00:15:00.000Z',
      rows,
      totals,
      instrumentation_coverage: coverage,
      byteLimit: 8192,
    });
    assert.ok(metas.length > 1, '500 series must split into multiple log parts');
    const windowId = metas[0].window_id;
    let partCount = metas[0].part_count;
    assert.strictEqual(partCount, metas.length);
    const reconstructed = [];
    let footerTotals = null;
    let footerCoverage = null;
    for (const meta of metas) {
      assert.strictEqual(meta.window_id, windowId);
      assert.ok(meta.part_index >= 0 && meta.part_index < partCount);
      assert.strictEqual(meta.part_count, partCount);
      const lineBytes = serializedLoggerLineBytes(meta);
      assert.ok(
        lineBytes <= 8192,
        `part ${meta.part_index} is ${lineBytes} bytes`,
      );
      reconstructed.push(...meta.rows);
      if (meta.part_index === partCount - 1) {
        footerTotals = meta.totals;
        footerCoverage = meta.instrumentation_coverage;
        assert.ok(meta.notes);
      } else {
        assert.strictEqual(meta.totals, undefined);
        assert.strictEqual(meta.instrumentation_coverage, undefined);
      }
    }
    assert.strictEqual(reconstructed.length, rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      assert.strictEqual(reconstructed[i].endpoint, rows[i].endpoint);
      assert.strictEqual(reconstructed[i].requests, rows[i].requests);
    }
    assert.deepStrictEqual(footerTotals, totals);
    assert.deepStrictEqual(footerCoverage, coverage);
    void LOG_MESSAGE;
  }

  {
    process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED = 'true';
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const {
      runWithSupabaseTrafficOperation,
    } = require('../src/lib/supabaseTrafficOperationContext');
    const base = async function () {
      return jsonResponse([{ id: 1 }]);
    };
    const fetch = createInstrumentedFetch(base);
    const response = await runWithSupabaseTrafficJob('cz_funnel_data_sync', () =>
      runWithSupabaseTrafficOperation('A_loadExistingJtByCzId', () => fetch(BASE)),
    );
    await drain(response);
    let foundOp = false;
    for (const key of getBucketsForTests().keys()) {
      if (key.indexOf('A_loadExistingJtByCzId') >= 0) {
        foundOp = true;
      }
    }
    assert.ok(foundOp, 'expected granular op in bucket key');
    delete process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED;
  }

  {
    resetForTests({ enabled: true, supabaseOrigin: SUPABASE_ORIGIN });
    setEnabledForTests(true);
    const { recordSample, buildWindowTotals } = require('../src/lib/supabaseTrafficMetrics');
    const endedAtMs = Date.now();
    recordSample({
      job: 'cz_funnel_data_sync',
      endpoint: 'GET /rest/v1/cz_funnel_solicitudes',
      method: 'GET',
      status: 200,
      durationMs: 2,
      endedAtMs,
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
    const covBefore = getCoverageForTests();
    assert.strictEqual(covBefore.record_samples >= 1, true);
    assert.strictEqual(
      covBefore.supabase_host_matched,
      covBefore.record_samples,
    );
    flushNowForTests(endedAtMs);
  }

  {
    process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED = 'true';
    const {
      packWindowRowsIntoLogParts,
      serializedLoggerLineBytes,
      recordGranularOp,
      buildWindowTotals,
    } = require('../src/lib/supabaseTrafficMetrics');
    const rows = Array.from({ length: 20 }, (_, i) => ({
      job: 'cz_funnel_data_sync',
      method: 'GET',
      endpoint: `GET /rest/v1/t_${i}`,
      op: 'A_loadExistingJtByCzId',
      requests: 5,
      duration_ms_sum: 50,
      duration_ms_max: 10,
      status: { '200': 5 },
      wire_req_cl_bytes: 0,
      wire_req_cl_count: 0,
      req_body_decoded_bytes: 0,
      req_body_decoded_count: 0,
      req_unmeasured_count: 0,
      wire_res_cl_bytes: 1000,
      wire_res_cl_count: 1,
      res_decoded_bytes: 2000,
      res_decoded_count: 1,
      res_unmeasured_count: 0,
    }));
    const granular_ops = [
      {
        job: 'cz_funnel_data_sync',
        op: 'A_loadExistingJtByCzId',
        invocations: 100,
        duration_ms_sum: 9999,
        rows_returned_sum: 5000,
      },
    ];
    const job_runtime = [
      {
        job: 'cz_funnel_data_sync',
        runs: 10,
        duration_ms_sum: 120000,
        heap_used_delta_max_bytes: 5000000,
      },
    ];
    const metas = packWindowRowsIntoLogParts({
      window_id: 'stw_footer',
      window_start: '2026-01-01T00:00:00.000Z',
      window_end: '2026-01-01T00:15:00.000Z',
      rows,
      totals: buildWindowTotals(rows),
      instrumentation_coverage: {
        record_samples: 100,
        supabase_host_matched: 100,
        res_measured_via_stream: 95,
        res_unmeasured: 0,
        instrumentation_errors: 0,
      },
      byteLimit: 8192,
      process_boot_id: 'test-boot',
      granular_ops,
      job_runtime,
    });
    for (const meta of metas) {
      assert.ok(
        serializedLoggerLineBytes(meta) <= 8192,
        'footer with granular blocks must respect byte limit',
      );
    }
    void recordGranularOp;
    delete process.env.SUPABASE_TRAFFIC_GRANULAR_ENABLED;
  }

  console.log('unit-supabase-traffic-metrics: all passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});