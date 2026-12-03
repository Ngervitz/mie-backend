'use strict';

/**
 * Equifax partner landing — public config from env (optional at boot).
 * Defaults match approved commercial v1; invalid env values are ignored at read time.
 */

const env = require('../config/env');

const DEFAULT_COUPON_CODE = 'COPANEL30';
const DEFAULT_DEST_URL =
  'https://www.clearing.com.uy/personas/ficha-producto/81/miclearing';

/** HTTPS hosts allowed for EQUIFAX_LANDING_DEST_URL (Equifax Uruguay storefront). */
const ALLOWED_DEST_HOSTS = Object.freeze([
  'clearing.com.uy',
  'www.clearing.com.uy',
  'equifax.com.uy',
  'www.equifax.com.uy',
]);

function isAllowedDestHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  if (!host) return false;
  for (const allowed of ALLOWED_DEST_HOSTS) {
    if (host === allowed) return true;
    if (host.endsWith('.' + allowed)) return true;
  }
  return false;
}

/**
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
function readDestUrl(raw) {
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_e) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!isAllowedDestHost(parsed.hostname)) return null;
  return parsed.toString();
}

/**
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
function readCouponCode(raw) {
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.length > 64) return null;
  if (/[\x00-\x1f<>'"&]/.test(trimmed)) return null;
  return trimmed;
}

function couponCode() {
  return (
    readCouponCode(env.equifaxLandingCouponCode) || DEFAULT_COUPON_CODE
  );
}

function destUrl() {
  return readDestUrl(env.equifaxLandingDestUrl) || DEFAULT_DEST_URL;
}

function destUrlConfigured() {
  const fromEnv = readDestUrl(env.equifaxLandingDestUrl);
  return Boolean(fromEnv);
}

module.exports = {
  DEFAULT_COUPON_CODE,
  DEFAULT_DEST_URL,
  ALLOWED_DEST_HOSTS,
  isAllowedDestHost,
  readDestUrl,
  readCouponCode,
  couponCode,
  destUrl,
  destUrlConfigured,
};