'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

/**
 * Run fn with an operation id on the ALS stack (isolated per async context).
 * @param {string} operationId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
function runWithSupabaseTrafficOperation(operationId, fn) {
  const parent = storage.getStore() || { opStack: [] };
  const opStack = parent.opStack.concat([String(operationId)]);
  return storage.run({ ...parent, opStack }, fn);
}

/**
 * @returns {string | null}
 */
function getSupabaseTrafficOperation() {
  const store = storage.getStore();
  if (!store || !Array.isArray(store.opStack) || !store.opStack.length) {
    return null;
  }
  return store.opStack[store.opStack.length - 1];
}

module.exports = {
  runWithSupabaseTrafficOperation,
  getSupabaseTrafficOperation,
};