'use strict';

/**
 * First-party attribution for Equifax landing (jt + UTMs).
 * Signed HttpOnly cookie — never sent to Equifax (outbound uses clean dest URL).
 */

const crypto = require('crypto');
const env = require('../config/env');
const { normalizeJt } = require('./sanitizeCzTrackingData');

const COOKIE_NAME = 'equifax_attrib';
const COOKIE_MAX_AGE_SEC = 60 * 60;
const UTM_KEYS = Object.freeze([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
]);

function clipUtm(raw, maxLen) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const clipped = trimmed.slice(0, maxLen);
  if (/[\x00-\x1f]/.test(clipped)) return null;
  return clipped;
}

/**
 * @param {import('express').Request} req
 * @returns {{ jt: string|null, utm: Record<string, string> }}
 */
function parseAttributionFromRequest(req) {
  const out = { jt: null, utm: {} };
  const q = req.query || {};
  out.jt = normalizeJt(
    typeof q.jt === 'string'
      ? q.jt
      : typeof q.JT === 'string'
        ? q.JT
        : '',
  );
  for (const key of UTM_KEYS) {
    const raw = q[key];
    if (typeof raw !== 'string') continue;
    const val = clipUtm(raw, 120);
    if (val) out.utm[key] = val;
  }
  return out;
}

function signingSecret() {
  const s = env.sessionSecret;
  return s && String(s).trim() ? String(s).trim() : null;
}

function signPayload(payloadB64) {
  const secret = signingSecret();
  if (!secret) return null;
  return crypto
    .createHmac('sha256', secret)
    .update(payloadB64)
    .digest('base64url');
}

/**
 * @param {{ jt: string|null, utm: Record<string, string> }} attrib
 * @returns {string|null} Set-Cookie value (full cookie header part after name=)
 */
function buildAttribCookie(attrib) {
  const secret = signingSecret();
  if (!secret) return null;
  const payload = {
    v: 1,
    jt: attrib.jt || null,
    utm: attrib.utm || {},
    iat: Date.now(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = signPayload(payloadB64);
  if (!sig) return null;
  const value = payloadB64 + '.' + sig;
  const secure = env.nodeEnv === 'production';
  const parts = [
    COOKIE_NAME + '=' + encodeURIComponent(value),
    'Path=/equifax',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + COOKIE_MAX_AGE_SEC,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function readAttribCookie(req) {
  const header = req.headers && req.headers.cookie;
  if (typeof header !== 'string' || !header) return null;
  const segments = header.split(';');
  for (const segment of segments) {
    const idx = segment.indexOf('=');
    if (idx === -1) continue;
    const key = segment.slice(0, idx).trim();
    if (key !== COOKIE_NAME) continue;
    let raw = segment.slice(idx + 1).trim();
    try {
      raw = decodeURIComponent(raw);
    } catch (_e) {
      return null;
    }
  const parts = raw.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sig] = parts;
    const expected = signPayload(payloadB64);
    if (!expected || !sig) return null;
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch (_e) {
      return null;
    }
    const jt = normalizeJt(parsed && parsed.jt != null ? String(parsed.jt) : '');
    const utm =
      parsed && parsed.utm && typeof parsed.utm === 'object'
        ? parsed.utm
        : {};
    const cleanUtm = {};
    for (const key of UTM_KEYS) {
      if (typeof utm[key] === 'string' && utm[key].trim()) {
        cleanUtm[key] = utm[key].trim().slice(0, 120);
      }
    }
    return { jt: jt || null, utm: cleanUtm };
  }
  return null;
}

module.exports = {
  COOKIE_NAME,
  UTM_KEYS,
  parseAttributionFromRequest,
  buildAttribCookie,
  readAttribCookie,
};