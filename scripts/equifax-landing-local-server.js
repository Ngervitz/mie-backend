'use strict';

const http = require('http');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

function stubModule(relPath, exportsValue) {
  const p = require.resolve(path.join(SRC, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsValue };
}

function createEquifaxLandingStore() {
  const impacts = new Map();
  const events = [];
  return {
    impacts: impacts,
    events: events,
    from: function (table) {
      const self = this;
      if (table === 'marketing_impacts') {
        const chain = {
          _eq: null,
          select: function () {
            return this;
          },
          eq: function (col, val) {
            this._eq = { col: col, val: val };
            return this;
          },
          maybeSingle: async function () {
            if (this._eq && this._eq.col === 'tracking_token') {
              const row = self.impacts.get(this._eq.val);
              return { data: row || null, error: null };
            }
            return { data: null, error: null };
          },
        };
        return chain;
      }
      if (table === 'marketing_impact_events') {
        return {
          insert: async function (row) {
            self.events.push(row);
            return { error: null };
          },
        };
      }
      return {
        insert: async function () {
          return { error: null };
        },
      };
    },
  };
}

async function startLocalEquifaxLandingServer(opts) {
  const options = opts || {};
  process.env.NODE_ENV = 'test';
  const store = options.store || createEquifaxLandingStore();

  if (!require.cache[require.resolve(path.join(SRC, 'config', 'env'))]) {
    stubModule('config/env', {
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'unit-equifax-landing-session-secret-xx',
      equifaxLandingCouponCode: options.couponCode || null,
      equifaxLandingDestUrl: options.destUrl || null,
    });
  } else {
    const exp = require.cache[
      require.resolve(path.join(SRC, 'config', 'env'))
    ].exports;
    exp.sessionSecret = 'unit-equifax-landing-session-secret-xx';
    exp.equifaxLandingCouponCode = options.couponCode || null;
    exp.equifaxLandingDestUrl = options.destUrl || null;
  }

  stubModule('clients/supabase', store);

  const express = require('express');
  const router = require(path.join(SRC, 'routes', 'equifax-landing-pages'));
  router.resetRateLimitForTests();

  const app = express();
  app.use(
    '/equifax',
    router,
    router.jsonErrorHandler,
  );

  const server = http.createServer(app);
  await new Promise(function (resolve) {
    server.listen(options.port || 0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  return {
    origin: origin,
    store: store,
    close: function () {
      return new Promise(function (resolve) {
        server.close(resolve);
      });
    },
  };
}

module.exports = {
  createEquifaxLandingStore,
  startLocalEquifaxLandingServer,
};