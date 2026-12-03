'use strict';

/**
 * Equifax commercial landing analytics.
 * Persists to marketing_impact_events when jt resolves to marketing_impacts.id.
 * Fail-open: never blocks the visitor. No form_step_* / loan funnel semantics.
 */

const crypto = require('crypto');
const logger = require('./logger');
const { normalizeJt } = require('./sanitizeCzTrackingData');

const EQUIFAX_EVENT_NAMES = Object.freeze([
  'equifax_landing_view',
  'equifax_coupon_copy',
  'equifax_outbound_click',
]);
const EQUIFAX_EVENT_SET = new Set(EQUIFAX_EVENT_NAMES);

function isEquifaxEventName(name) {
  return EQUIFAX_EVENT_SET.has(String(name || '').trim());
}

async function lookupImpactIdByJt(supabase, jt) {
  const token = normalizeJt(jt);
  if (!token) return null;
  try {
    const { data, error } = await supabase
      .from('marketing_impacts')
      .select('id')
      .eq('tracking_token', token)
      .maybeSingle();
    if (error || !data || !data.id) return null;
    return String(data.id);
  } catch (_e) {
    return null;
  }
}

/**
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string|null} impactId
 * @param {string} eventName
 * @param {{ jt?: string|null, utm?: Record<string, string> }} [meta]
 */
function recordEquifaxEvent(supabase, impactId, eventName, meta) {
  if (!isEquifaxEventName(eventName)) return;

  const logBase = {
    kind: 'equifax_landing_event',
    event_name: eventName,
    attributed: Boolean(impactId),
    jt_suffix:
      meta && meta.jt && String(meta.jt).length >= 4
        ? String(meta.jt).slice(-4)
        : null,
  };

  if (!impactId) {
    logger.info('equifax landing event (no marketing impact)', logBase);
    return;
  }

  const externalEventId = crypto.randomUUID();
  try {
    supabase
      .from('marketing_impact_events')
      .insert({
        impact_id: impactId,
        source: 'janus',
        event_name: eventName,
        occurred_at: new Date().toISOString(),
        external_event_id: externalEventId,
      })
      .then(function (res) {
        if (res && res.error) {
          logger.warn('equifax landing event insert failed', {
            ...logBase,
            reason: 'insert_failed',
          });
        }
      })
      .catch(function () {
        logger.warn('equifax landing event insert failed', {
          ...logBase,
          reason: 'insert_failed',
        });
      });
  } catch (_e) {
    logger.warn('equifax landing event dispatch failed', {
      ...logBase,
      reason: 'dispatch_failed',
    });
  }
}

/**
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ jt: string|null, utm: Record<string, string> }} attrib
 * @param {string} eventName
 */
async function recordEquifaxEventForAttrib(supabase, attrib, eventName) {
  const jt = attrib && attrib.jt ? attrib.jt : null;
  const impactId = await lookupImpactIdByJt(supabase, jt);
  recordEquifaxEvent(supabase, impactId, eventName, {
    jt: jt,
    utm: attrib && attrib.utm ? attrib.utm : {},
  });
}

module.exports = {
  EQUIFAX_EVENT_NAMES,
  isEquifaxEventName,
  lookupImpactIdByJt,
  recordEquifaxEvent,
  recordEquifaxEventForAttrib,
};