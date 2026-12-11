'use strict';

const assert = require('assert');
const {
  stableFingerprintSerialize,
  stableNormalize,
} = require('../src/lib/stableFingerprintSerialize');
const {
  observeSolicitudesPage,
  resetForTests,
  setEnabledForTests,
  flushShadowBucket,
  getStateSizeForTests,
} = require('../src/lib/czFunnelShadowFingerprints');
const {
  runWithSupabaseTrafficJob,
} = require('../src/lib/supabaseTrafficJobContext');

function run() {
  {
    const a = { b: 1, a: 2, nested: { z: 1, y: 2 } };
    const b = { a: 2, b: 1, nested: { y: 2, z: 1 } };
    assert.strictEqual(
      stableFingerprintSerialize(a),
      stableFingerprintSerialize(b),
    );
    assert.notStrictEqual(
      stableFingerprintSerialize({ a: 1 }),
      stableFingerprintSerialize({ a: '1' }),
    );
    assert.deepStrictEqual(stableNormalize([{ c: 1, b: 2 }]), [{ c: 1, b: 2 }]);
  }

  resetForTests({ enabled: true });
  setEnabledForTests(true);

  const incoming = new Map([
    [
      42,
      {
        cz_id: 42,
        celular: '099',
        tracking_data_summary: { jt: 'x' },
      },
    ],
  ]);
  const merged = new Map([
    [
      42,
      {
        cz_id: 42,
        celular: '099',
        tracking_data_summary: { jt: 'x' },
        incoming_hist_max: null,
        incoming_hist_estado_id: null,
      },
    ],
  ]);
  const hist = new Map([[42, [{ cz_historico_id: 1, cz_solicitud_id: 42, estado: 'a' }]]]);

  runWithSupabaseTrafficJob('cz_funnel_data_sync', function () {
    observeSolicitudesPage({ incomingByCzId: incoming, mergedByCzId: merged, histByCzId: hist });
    observeSolicitudesPage({ incomingByCzId: incoming, mergedByCzId: merged, histByCzId: hist });
  });

  const bucket = Math.floor(Date.now() / 900_000) * 900_000;
  const flushed = flushShadowBucket(bucket);
  assert.ok(flushed);
  assert.strictEqual(flushed.classifications.observations, 2);
  assert.ok(flushed.classifications.incoming_unchanged >= 1);
  assert.ok(flushed.classifications.potentially_redundant_all_three >= 1);
  assert.ok(getStateSizeForTests() >= 1);

  {
    resetForTests({ enabled: true });
    setEnabledForTests(true);
    const maxBefore = process.env.CZ_SHADOW_FP_MAX_ENTRIES;
    process.env.CZ_SHADOW_FP_MAX_ENTRIES = '2';
    for (let i = 0; i < 5; i += 1) {
      const inc = new Map([[1000 + i, { cz_id: 1000 + i, n: i }]]);
      const mer = new Map([[1000 + i, { cz_id: 1000 + i, n: i }]]);
      observeSolicitudesPage({
        incomingByCzId: inc,
        mergedByCzId: mer,
        histByCzId: new Map([[1000 + i, []]]),
      });
    }
    const evictionBucket =
      Math.floor(Date.now() / 900_000) * 900_000;
    const evictFlush = flushShadowBucket(evictionBucket);
    assert.ok(getStateSizeForTests() <= 2);
    assert.ok(evictFlush && evictFlush.evictions >= 1);
    if (maxBefore == null) {
      delete process.env.CZ_SHADOW_FP_MAX_ENTRIES;
    } else {
      process.env.CZ_SHADOW_FP_MAX_ENTRIES = maxBefore;
    }
  }

  console.log('unit-cz-funnel-shadow-fingerprints: all passed');
}

run();