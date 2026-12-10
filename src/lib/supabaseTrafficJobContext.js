'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

/**
 * @param {string} jobId
 * @returns {string | null}
 */
function getSupabaseTrafficJob() {
  const store = storage.getStore();
  if (!store || !store.jobId) {
    return null;
  }
  return store.jobId;
}

/**
 * @param {string} jobId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
function runWithSupabaseTrafficJob(jobId, fn) {
  return storage.run({ jobId: String(jobId) }, fn);
}

/**
 * Express middleware helper — run the rest of the chain inside ALS jobId.
 * @param {string} jobId
 */
function enterSupabaseTrafficJob(jobId, next) {
  storage.run({ jobId: String(jobId) }, next);
}

module.exports = {
  getSupabaseTrafficJob,
  runWithSupabaseTrafficJob,
  enterSupabaseTrafficJob,
};