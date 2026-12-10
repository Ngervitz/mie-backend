'use strict';

/** Canonical job ids for POST /jobs/* (cron + manual). */
const JOBS_CANONICAL = {
  '/run-cz-data-sync': 'cz_funnel_data_sync',
  '/run-cz-solicitudes-tip-sync': 'cz_funnel_solicitudes_tip_sync',
  '/run-affiliate-attribution': 'affiliate_attribution',
  '/run-cz-sync': 'cz_sync',
  '/run-sync': 'daily_sync',
  '/run-activity': 'activity',
  '/run-metaagente': 'meta_agente',
  '/run-own-ad-changes': 'own_ad_changes',
  '/run-economic-calendar': 'economic_calendar',
  '/run-search-trends': 'search_trends',
  '/run-discovery-refresh': 'discovery_refresh',
  '/run-ga4-metrics': 'ga4_metrics',
  '/run-instagram-posts-sync': 'instagram_posts_sync',
  '/run-instagram-dms-sync': 'instagram_dms_sync',
  '/run-instagram-comments-poll': 'instagram_comments_poll',
  '/run-instagram-reply-recovery': 'instagram_reply_recovery',
  '/run-facebook-posts-sync': 'facebook_posts_sync',
  '/run-facebook-comments-poll': 'facebook_comments_poll',
  '/run-facebook-reply-recovery': 'facebook_reply_recovery',
  '/run-bcu-usd-rate-sync': 'bcu_usd_rate_sync',
  '/run-miplan-debt-optin-sync': 'miplan_debt_optin_sync',
  '/run-sms-notifyme-poll': 'sms_notifyme_poll',
  '/run-pre-cutoff-catchup-survey-invite': 'pre_cutoff_catchup_survey_invite',
  '/run-provider-fallback-worker': 'provider_fallback_worker',
  '/run-rechazados-survey-invite-due': 'rechazados_survey_invite_due',
  '/run-liquidity-cycle-sync': 'liquidity_cycle_sync',
  '/run-serp-import-sync': 'serp_import_sync',
  '/run-keyword-cpc-sync': 'keyword_cpc_sync',
  '/run-discovered-term-cpc-sync': 'discovered_term_cpc_sync',
  '/run-keyword-run-analysis': 'keyword_run_analysis',
};

function jobIdFromJobsPath(pathname) {
  const pathOnly = pathname.split('?')[0];
  if (JOBS_CANONICAL[pathOnly]) {
    return JOBS_CANONICAL[pathOnly];
  }
  const slug = pathOnly.replace(/^\//, '').replace(/-/g, '_');
  return slug ? `jobs:${slug}` : 'jobs:unknown';
}

module.exports = {
  JOBS_CANONICAL,
  jobIdFromJobsPath,
};