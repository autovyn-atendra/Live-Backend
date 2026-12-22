"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

const requestContextStorage = new AsyncLocalStorage();

/**
 * Execute callback inside an isolated async request context.
 * Prevents shared pooled Sequelize instances from closing over HTTP `req` objects.
 */
function runWithRequestContext(context, fn) {
  return requestContextStorage.run(context || {}, fn);
}

/**
 * Retrieve active request context for the current async execution chain.
 */
function getRequestContext() {
  return requestContextStorage.getStore() || null;
}

/**
 * Forward Sequelize SQL logs safely to the active request's logQuery hook (redacted downstream).
 */
function logQueryToRequestContext(sql) {
  const ctx = getRequestContext();
  if (ctx && typeof ctx.logQuery === "function") {
    try {
      ctx.logQuery(sql);
    } catch (_) {
      // Never allow request logging failures to abort SQL execution
    }
  }
}

module.exports = {
  requestContextStorage,
  runWithRequestContext,
  getRequestContext,
  logQueryToRequestContext,
};

