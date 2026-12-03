'use strict';

/**
 * node scripts/unit-equifax-landing-pages.js
 */

const assert = require('assert');
const {
  startLocalEquifaxLandingServer,
} = require('./equifax-landing-local-server');

async function getText(origin, urlPath, opts) {
  const res = await fetch(origin + urlPath, opts || {});
  const text = await res.text();
  const headers = res.headers;
  return { status: res.status, text: text, headers: headers, url: res.url };
}

async function postJson(origin, urlPath, body, headers) {
  const res = await fetch(origin + urlPath, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_e) {
    json = null;
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function main() {
  const h = await startLocalEquifaxLandingServer();
  const {
    readDestUrl,
    readCouponCode,
    destUrl,
  } = require('../src/lib/equifaxLandingConfig');

  assert.strictEqual(readCouponCode('COPANEL30'), 'COPANEL30');
  assert.strictEqual(
    readDestUrl(
      'https://www.clearing.com.uy/personas/ficha-producto/81/miclearing',
    ),
    'https://www.clearing.com.uy/personas/ficha-producto/81/miclearing',
  );
  assert.strictEqual(readDestUrl('http://evil.com/x'), null);
  assert.strictEqual(
    readDestUrl('https://evil.com/clearing.com.uy'),
    null,
  );

  const origin = h.origin;
  const store = h.store;

  const landing = await getText(origin, '/equifax/');
  assert.strictEqual(landing.status, 200);
  assert.ok(landing.text.indexOf('COPANEL30') !== -1);
  assert.ok(landing.text.indexOf('conoce-control-financiero.png') !== -1);
  assert.ok(landing.text.indexOf('equifax-hero__cta') !== -1);
  assert.ok(landing.text.indexOf('id="equifax-modal"') !== -1);
  assert.ok(landing.text.indexOf('coupon-panel') === -1);
  assert.ok(landing.headers.get('referrer-policy') === 'no-referrer');

  const css = await getText(origin, '/equifax/equifax.css');
  assert.strictEqual(css.status, 200);
  const js = await getText(origin, '/equifax/equifax.js');
  assert.strictEqual(js.status, 200);
  const img = await getText(origin, '/equifax/assets/conoce-control-financiero.png');
  assert.strictEqual(img.status, 200);

  const jt = 'abcdefghijklmnopqrstuv';
  store.impacts.set(jt, { id: 'impact-unit-equifax-1' });
  const withJt = await getText(
    origin,
    '/equifax/?jt=' + jt + '&utm_source=sms&utm_campaign=test',
  );
  assert.strictEqual(withJt.status, 200);
  const setCookie = withJt.headers.get('set-cookie') || '';
  assert.ok(setCookie.indexOf('equifax_attrib=') !== -1);

  await new Promise(function (r) {
    setTimeout(r, 30);
  });
  assert.ok(
    store.events.some(function (e) {
      return e.event_name === 'equifax_landing_view';
    }),
  );

  const out = await fetch(origin + '/equifax/out', {
    redirect: 'manual',
    headers: { cookie: setCookie.split(';')[0] },
  });
  assert.strictEqual(out.status, 302);
  const loc = out.headers.get('location') || '';
  assert.strictEqual(loc, destUrl());
  assert.ok(
    store.events.some(function (e) {
      return e.event_name === 'equifax_outbound_click';
    }),
  );

  const ev = await postJson(origin, '/equifax/v1/event', {
    event_name: 'equifax_coupon_copy',
  }, { cookie: setCookie.split(';')[0] });
  assert.strictEqual(ev.status, 200);
  assert.ok(ev.body && ev.body.ok === true);

  await h.close();
  console.log('unit-equifax-landing-pages: ok');
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});