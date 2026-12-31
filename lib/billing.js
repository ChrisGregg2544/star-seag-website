/* Shared billing, child-counting, trial, and access helpers.
   First child lives on the parent's own profile (parent_id IS NULL).
   Extra children are profiles with parent_id = the parent. */

export const FIRST_CHILD_PENCE = 1499;
export const EXTRA_CHILD_PENCE = 1000;
export const PAST_DUE_GRACE_DAYS = 7;
export const DEFAULT_TRIAL_DAYS = 7;
export const FREE_SPRINT_ALLOWANCE = 3;
export const PRINTABLE_PAPERS_PER_WEEK = 3;

export function trialDaysFromEnv(env = process.env) {
  const raw = env?.STRIPE_TRIAL_DAYS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_TRIAL_DAYS;
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TRIAL_DAYS;
  return Math.min(90, n);
}

export function monthlyAmountPence(childCount) {
  const n = Math.max(1, Number(childCount) || 1);
  return FIRST_CHILD_PENCE + Math.max(0, n - 1) * EXTRA_CHILD_PENCE;
}

export function formatGbpFromPence(pence) {
  const n = Number(pence) || 0;
  const pounds = Math.trunc(n / 100);
  const pennies = Math.abs(n % 100);
  return pennies === 0 ? String(pounds) : `${pounds}.${String(pennies).padStart(2, '0')}`;
}

export function isArchived(profile) {
  return !!(profile && profile.archived_at);
}

/** Original onboarded child stored on the parent profile. */
export function isPrimaryChild(profile, parentId) {
  if (!profile || !parentId) return false;
  if (profile.id !== parentId) return false;
  if (profile.parent_id) return false;
  if (isArchived(profile)) return false;
  return !!profile.year_group;
}

export function isLinkedChild(profile, parentId) {
  if (!profile || !parentId) return false;
  if (profile.parent_id !== parentId) return false;
  if (isArchived(profile)) return false;
  return true;
}

/**
 * Count billable children: primary profile (if it has a year group) plus
 * linked, non-archived children. Never double-counts the parent id.
 */
export function countBillableChildren(parentId, profiles) {
  const rows = Array.isArray(profiles) ? profiles : [];
  const seen = new Set();
  let count = 0;
  for (const row of rows) {
    if (!row?.id || seen.has(row.id)) continue;
    if (isPrimaryChild(row, parentId) || isLinkedChild(row, parentId)) {
      seen.add(row.id);
      count++;
    }
  }
  return count;
}

export function listBillableChildren(parentId, profiles) {
  const rows = Array.isArray(profiles) ? profiles : [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row?.id || seen.has(row.id)) continue;
    if (isPrimaryChild(row, parentId) || isLinkedChild(row, parentId)) {
      seen.add(row.id);
      out.push(row);
    }
  }
  return out;
}

export function calcExamYear(yearGroup, now = new Date()) {
  const month = now.getMonth() + 1;
  if (yearGroup === 'P7') return month >= 11 ? now.getFullYear() + 1 : now.getFullYear();
  return month >= 11 ? now.getFullYear() + 2 : now.getFullYear() + 1;
}

export function trialAlreadyUsed(sub) {
  if (!sub) return false;
  if (sub.trial_used === true) return true;
  if (sub.trial_end) return true;
  if (sub.stripe_subscription_id) return true;
  const status = sub.subscription_status;
  if (status === 'trialing' || status === 'active' || status === 'past_due') {
    return !!(sub.stripe_customer_id || sub.stripe_subscription_id || sub.trial_end);
  }
  if ((status === 'cancelled' || status === 'inactive') && sub.stripe_customer_id) return true;
  return false;
}

export function isCurrentlySubscribedStatus(status) {
  return status === 'active' || status === 'trialing' || status === 'past_due';
}

export function trialEligible(sub) {
  if (!sub) return true;
  if (sub.subscription_status === 'active' || sub.subscription_status === 'trialing' || sub.subscription_status === 'past_due') {
    return false;
  }
  return !trialAlreadyUsed(sub);
}

export function checkoutTrialDays(sub, env = process.env) {
  if (!trialEligible(sub)) return 0;
  return trialDaysFromEnv(env);
}

/** Promo codes must not stack with a trial. */
export function allowPromotionCodes(trialDays) {
  return !(Number(trialDays) > 0);
}

export function pastDueGraceMs() {
  return PAST_DUE_GRACE_DAYS * 24 * 60 * 60 * 1000;
}

export function hasPaidAccess(sub, now = new Date()) {
  if (!sub) return false;
  const status = sub.subscription_status;
  if (status === 'active' || status === 'trialing') {
    if (sub.past_due_since) {
      const since = new Date(sub.past_due_since).getTime();
      if (Number.isFinite(since) && now.getTime() - since > pastDueGraceMs()) return false;
    }
    return true;
  }
  if (status === 'past_due') {
    const stamp = sub.past_due_since || sub.updated_at;
    if (!stamp) return true;
    const since = new Date(stamp).getTime();
    if (!Number.isFinite(since)) return true;
    return now.getTime() - since <= pastDueGraceMs();
  }
  return false;
}

export function mapStripeSubscriptionStatus(stripeStatus) {
  if (stripeStatus === 'active') return 'active';
  if (stripeStatus === 'trialing') return 'trialing';
  if (stripeStatus === 'past_due') return 'past_due';
  if (stripeStatus === 'canceled' || stripeStatus === 'cancelled') return 'inactive';
  if (stripeStatus === 'unpaid' || stripeStatus === 'incomplete_expired') return 'inactive';
  return 'inactive';
}

export function subjectForPaperQuestion(q) {
  const n = Number(q?.n);
  if (Number.isFinite(n) && n >= 1) return n <= 28 ? 'english' : 'maths';
  const topic = String(q?.topic || '').toLowerCase();
  const maths = ['arithmetic', 'geometry', 'fractions_decimals', 'measurement', 'statistics', 'algebra_sequences'];
  if (maths.some((m) => topic.includes(m) || topic.replace(/_/g, ' ').includes(m.replace(/_/g, ' ')))) {
    return 'maths';
  }
  return 'english';
}

export function isCompletedSession(session) {
  if (!session || !session.completed_at) return false;
  if (session.session_type === 'real_life_test' && (session.score == null || session.score === '')) {
    return false;
  }
  return true;
}

export function publicBillingConfig(env = process.env) {
  const trialDays = trialDaysFromEnv(env);
  return {
    trialDays,
    firstChildGbp: formatGbpFromPence(FIRST_CHILD_PENCE),
    extraChildGbp: formatGbpFromPence(EXTRA_CHILD_PENCE),
    firstChildPence: FIRST_CHILD_PENCE,
    extraChildPence: EXTRA_CHILD_PENCE,
    pastDueGraceDays: PAST_DUE_GRACE_DAYS,
  };
}
