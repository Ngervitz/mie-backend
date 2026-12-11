const { createClient } = require('@supabase/supabase-js');
const ws = require('ws');
const env = require('../config/env');

const {
  createInstrumentedFetch,
  startFlushTimer,
  instrumentationActive,
} = require('../lib/supabaseTrafficMetrics');

const clientOptions = {
  realtime: {
    transport: ws,
  },
};

if (instrumentationActive() || env.czFunnelShadowFingerprintsEnabled) {
  clientOptions.global = {
    fetch: createInstrumentedFetch(globalThis.fetch),
  };
  startFlushTimer();
}

const supabase = createClient(
  env.supabaseUrl,
  env.supabaseServiceRoleKey,
  clientOptions,
);

module.exports = supabase;
