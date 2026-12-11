'use strict';

const env = require('../config/env');
const {
  enterSupabaseTrafficJob,
  getSupabaseTrafficJob,
} = require('../lib/supabaseTrafficJobContext');
const { jobIdFromJobsPath } = require('../lib/supabaseTrafficJobIds');

function httpJobId(req) {
  const path = req.originalUrl ? req.originalUrl.split('?')[0] : req.path;
  const method = (req.method || 'GET').toUpperCase();
  return `http:${method} ${path}`;
}

function trafficJobContextEnabled() {
  return (
    env.supabaseTrafficMetricsEnabled ||
    env.supabaseTrafficGranularEnabled ||
    env.czFunnelShadowFingerprintsEnabled
  );
}

function supabaseTrafficHttpMiddleware(req, res, next) {
  if (!trafficJobContextEnabled()) {
    next();
    return;
  }
  if (getSupabaseTrafficJob()) {
    next();
    return;
  }
  enterSupabaseTrafficJob(httpJobId(req), next);
}

function supabaseTrafficJobsMiddleware(req, res, next) {
  if (!trafficJobContextEnabled()) {
    next();
    return;
  }
  const pathOnly = (req.path || '').split('?')[0];
  const jobId = jobIdFromJobsPath(pathOnly);
  enterSupabaseTrafficJob(jobId, next);
}

module.exports = {
  supabaseTrafficHttpMiddleware,
  supabaseTrafficJobsMiddleware,
};