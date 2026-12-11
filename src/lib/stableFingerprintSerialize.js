'use strict';

/**
 * Deterministic JSON-like serialization for shadow fingerprints.
 * Only normalizes structure (sorted object keys); values are preserved as-is from the mapper.
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function stableFingerprintSerialize(value) {
  return JSON.stringify(stableNormalize(value));
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function stableNormalize(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    return value;
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      out[k] = stableNormalize(value[k]);
    }
    return out;
  }
  return String(value);
}

module.exports = {
  stableFingerprintSerialize,
  stableNormalize,
};