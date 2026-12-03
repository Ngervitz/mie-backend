'use strict';

/**
 * Public Equifax partner landing (/equifax). Mounted before requireAuth.
 * Exposes only public/equifax assets — not the rest of public/.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const logger = require('../lib/logger');
const { couponCode, destUrl } = require('../lib/equifaxLandingConfig');
const {
  parseAttributionFromRequest,
  buildAttribCookie,
  readAttribCookie,
} = require('../lib/equifaxLandingAttrib');
const {
  isEquifaxEventName,
  recordEquifaxEventForAttrib,
} = require('../lib/equifaxLandingTracking');

const router = express.Router();

const EQUIFAX_ROOT = path.join(__dirname, '..', '..', 'public', 'equifax');
const INDEX_HTML = path.join(EQUIFAX_ROOT, 'index.html');
const CACHE = { indexShell: null };

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 80;
const rateHits = new Map();

function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function indexShell() {
  if (process.env.NODE_ENV === 'production') {
    if (!CACHE.indexShell) {
      CACHE.indexShell = readUtf8(INDEX_HTML);
    }
    return CACHE.indexShell;
  }
  return readUtf8(INDEX_HTML);
}

function indexHtml() {
  return indexShell().replace(
    '<!--EQUIFAX_COUPON-->',
    escapeHtml(couponCode()),
  );
}

function sendHtml(res, html) {
  res.set('Cache-Control', 'public, max-age=120');
  res.set('Referrer-Policy', 'no-referrer');
  res.type('html').send(html);
}

function getClientIp(req) {
  if (req.socket && req.socket.remoteAddress) {
    return String(req.socket.remoteAddress);
  }
  return 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const rec = rateHits.get(ip);
  if (!rec || now - rec.start >= RATE_WINDOW_MS) {
    rateHits.set(ip, { start: now, count: 1 });
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_MAX;
}

function resetRateLimitForTests() {
  rateHits.clear();
}

async function recordLandingView(req) {
  try {
    const supabase = require('../clients/supabase');
    const attrib =
      parseAttributionFromRequest(req) ||
      readAttribCookie(req) || { jt: null, utm: {} };
    await recordEquifaxEventForAttrib(
      supabase,
      attrib,
      'equifax_landing_view',
    );
  } catch (_e) {
  }
}

router.get('/', function serveEquifaxLanding(req, res, next) {
  try {
    const attrib = parseAttributionFromRequest(req);
    const cookie = buildAttribCookie(attrib);
    if (cookie) {
      res.append('Set-Cookie', cookie);
    }
    sendHtml(res, indexHtml());
    recordLandingView(req);
  } catch (err) {
    next(err);
  }
});

router.get('/equifax.css', function serveCss(req, res, next) {
  res.sendFile(path.join(EQUIFAX_ROOT, 'equifax.css'), { maxAge: '1h' }, function (err) {
    if (err) next(err);
  });
});

router.get('/equifax.js', function serveJs(req, res, next) {
  res.set('Cache-Control', 'public, max-age=300');
  res.type('application/javascript');
  res.sendFile(path.join(EQUIFAX_ROOT, 'equifax.js'), function (err) {
    if (err) next(err);
  });
});

router.get('/out', async function serveOutbound(req, res) {
  const target = destUrl();
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');

  try {
    const supabase = require('../clients/supabase');
    const attrib =
      readAttribCookie(req) || parseAttributionFromRequest(req);
    await recordEquifaxEventForAttrib(
      supabase,
      attrib,
      'equifax_outbound_click',
    );
  } catch (_e) {
    logger.warn('equifax outbound tracking failed', {
      kind: 'equifax_landing_event',
      reason: 'outbound_track_failed',
    });
  }

  return res.redirect(302, target);
});

router.post(
  '/v1/event',
  express.json({ limit: '512b' }),
  async function postEquifaxEvent(req, res) {
    if (isRateLimited(getClientIp(req))) {
      return res.status(429).json({ ok: false });
    }

    const body = req.body;
    const eventName =
      body && typeof body.event_name === 'string'
        ? body.event_name.trim()
        : '';
    if (!isEquifaxEventName(eventName)) {
      return res.status(400).json({ ok: false });
    }

    try {
      const supabase = require('../clients/supabase');
      const attrib = readAttribCookie(req) || { jt: null, utm: {} };
      await recordEquifaxEventForAttrib(supabase, attrib, eventName);
    } catch (_e) {
      /* fail-open */
    }

    return res.status(200).json({ ok: true });
  },
);

const EQUIFAX_ASSETS_ROOT = path.join(EQUIFAX_ROOT, 'assets');
router.use(
  '/assets',
  express.static(EQUIFAX_ASSETS_ROOT, {
    index: false,
    fallthrough: false,
    maxAge: '7d',
  }),
  function equifaxAssetsStaticError(err, req, res, next) {
    const code = Number(err && (err.statusCode || err.status)) || 0;
    if (code >= 400 && code < 500) {
      res.sendStatus(code);
      return;
    }
    next(err);
  },
);

router.jsonErrorHandler = function jsonErrorHandler(err, req, res, next) {
  if (!err) return next();
  if (
    err.type === 'entity.parse.failed' ||
    err.status === 400 ||
    err instanceof SyntaxError
  ) {
    return res.status(400).json({ ok: false });
  }
  return next(err);
};

module.exports = router;
module.exports.resetRateLimitForTests = resetRateLimitForTests;