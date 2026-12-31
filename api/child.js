/* ══════════════════════════════════════════════════════
   /api/child.js
   Consolidated child-profile management endpoint.

     POST ?action=add              — create child profile + update Stripe billing
     POST ?action=edit             — update child name / year_group / exam_year
     POST ?action=archive          — archive a linked child and reduce the bill
     POST ?action=get-parent-stats — sessions + progress for parent's children
══════════════════════════════════════════════════════ */
export const config = { maxDuration: 15 };

import { normalizeQuestionResults } from '../lib/progress.js';
import { calcExamYear, hasPaidAccess, monthlyAmountPence, formatGbpFromPence } from '../lib/billing.js';
import {
  fetchFamilyProfiles,
  fetchParentSubscription,
  updateStripeSubscriptionAmount,
  upsertChildrenCount,
} from '../lib/family.js';

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';

function sbFetch(path, method, body, serviceKey, extraHeaders = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      'Content-Type':  'application/json',
      'apikey':        serviceKey,
      'Authorization': `Bearer ${serviceKey}`,
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function verifyJwt(jwt, serviceKey) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${jwt}` },
  });
  if (!r.ok) return null;
  const { id } = await r.json();
  return id || null;
}

async function syncBillingAfterCountChange({ serviceKey, stripeKey, parentId, childCount }) {
  const amountPence = monthlyAmountPence(Math.max(1, childCount));
  const monthlyGbp = formatGbpFromPence(amountPence);
  const sub = await fetchParentSubscription(sbFetch, serviceKey, parentId);
  const subscribed = hasPaidAccess(sub);
  const stripeSubId = subscribed ? (sub?.stripe_subscription_id || null) : null;

  if (stripeSubId) {
    if (!stripeKey) {
      const err = new Error('Payment configuration error');
      err.status = 500;
      throw err;
    }
    await updateStripeSubscriptionAmount({
      stripeKey,
      subscriptionId: stripeSubId,
      amountPence,
    });
  }

  const counted = await upsertChildrenCount(sbFetch, serviceKey, parentId, Math.max(1, childCount));
  if (!counted) {
    console.error('[child] children_count upsert failed for', parentId);
  }

  return { monthlyGbp, amountPence, billed: !!stripeSubId, subscribed };
}

async function handleAdd(req, res, serviceKey, callerId) {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const body = req.body || {};
  if (typeof body.name !== 'string') {
    return res.status(400).json({ ok: false, error: 'Name is required' });
  }
  const trimmedName = body.name.trim().slice(0, 64);
  const year_group = body.year_group;
  if (!trimmedName) return res.status(400).json({ ok: false, error: 'Name is required' });
  if (!['P6', 'P7'].includes(year_group)) {
    return res.status(400).json({ ok: false, error: 'year_group must be P6 or P7' });
  }

  let sub;
  try {
    sub = await fetchParentSubscription(sbFetch, serviceKey, callerId);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Could not check subscription' });
  }
  if (!hasPaidAccess(sub)) {
    return res.status(402).json({
      ok: false,
      error: 'Adding a child requires an active subscription or trial. Start a subscription first, then add the extra child.',
    });
  }

  const exam_year = calcExamYear(year_group);

  const insertRes = await sbFetch('profiles', 'POST', {
    parent_id:         callerId,
    name:              trimmedName,
    year_group,
    exam_year,
    onboarded:         true,
    free_sprints_used: 0,
    updated_at:        new Date().toISOString(),
  }, serviceKey, { Prefer: 'return=representation' });

  if (!insertRes.ok) {
    const text = await insertRes.text();
    console.error('[child/add] insert error:', insertRes.status, text.slice(0, 300));
    return res.status(500).json({ ok: false, error: 'Failed to create child profile' });
  }
  const [child] = await insertRes.json();

  let family;
  try {
    family = await fetchFamilyProfiles(sbFetch, serviceKey, callerId);
  } catch (err) {
    await sbFetch(`profiles?id=eq.${child.id}`, 'DELETE', undefined, serviceKey, { Prefer: 'return=minimal' });
    return res.status(500).json({ ok: false, error: 'Child could not be counted for billing. Please try again.' });
  }

  const childCount = Math.max(1, family.childCount);
  try {
    const billing = await syncBillingAfterCountChange({
      serviceKey, stripeKey, parentId: callerId, childCount,
    });
    console.log(`[child/add] child ${child.id} created for parent ${callerId} → £${billing.monthlyGbp}/month`);
    return res.status(200).json({
      ok: true,
      childId: child.id,
      name: child.name,
      childCount,
      newMonthlyGbp: billing.monthlyGbp,
      billed: billing.billed,
    });
  } catch (err) {
    console.error('[child/add] billing update failed, rolling back child:', err.message);
    await sbFetch(`profiles?id=eq.${child.id}`, 'DELETE', undefined, serviceKey, { Prefer: 'return=minimal' });
    return res.status(502).json({
      ok: false,
      error: 'The child was not added because the subscription price could not be updated. Please try again or contact support.',
    });
  }
}

async function handleArchive(req, res, serviceKey, callerId) {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const childId = req.body?.childId;
  if (!childId) return res.status(400).json({ ok: false, error: 'childId is required' });
  if (childId === callerId) {
    return res.status(400).json({
      ok: false,
      error: 'The original child on this account cannot be archived. Cancel the subscription if you no longer need STAR.',
    });
  }

  const ownerRes = await sbFetch(
    `profiles?id=eq.${childId}&parent_id=eq.${callerId}&select=id,name,archived_at`,
    'GET', undefined, serviceKey
  );
  if (!ownerRes.ok) {
    const txt = await ownerRes.text();
    if (/archived_at|column|schema cache/i.test(txt)) {
      return res.status(503).json({
        ok: false,
        error: 'Archiving is not available until the billing migration has been applied.',
      });
    }
    return res.status(500).json({ ok: false, error: 'Could not load child profile' });
  }
  const ownerRows = await ownerRes.json();
  if (!Array.isArray(ownerRows) || !ownerRows.length) {
    return res.status(403).json({ ok: false, error: 'Not authorised for this child' });
  }
  if (ownerRows[0].archived_at) {
    return res.status(200).json({ ok: true, alreadyArchived: true, childId });
  }

  const patchRes = await sbFetch(
    `profiles?id=eq.${childId}`,
    'PATCH',
    { archived_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    serviceKey,
    { Prefer: 'return=representation' }
  );
  if (!patchRes.ok) {
    const text = await patchRes.text();
    console.error('[child/archive] patch error:', text.slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Failed to archive child' });
  }

  let family;
  try {
    family = await fetchFamilyProfiles(sbFetch, serviceKey, callerId);
  } catch (err) {
    await sbFetch(`profiles?id=eq.${childId}`, 'PATCH', { archived_at: null }, serviceKey, { Prefer: 'return=minimal' });
    return res.status(500).json({ ok: false, error: 'Could not recount children after archive' });
  }

  const childCount = Math.max(1, family.childCount);
  try {
    const billing = await syncBillingAfterCountChange({
      serviceKey, stripeKey, parentId: callerId, childCount,
    });
    return res.status(200).json({
      ok: true,
      childId,
      childCount,
      newMonthlyGbp: billing.monthlyGbp,
    });
  } catch (err) {
    console.error('[child/archive] billing update failed, restoring child:', err.message);
    await sbFetch(`profiles?id=eq.${childId}`, 'PATCH', { archived_at: null }, serviceKey, { Prefer: 'return=minimal' });
    return res.status(502).json({
      ok: false,
      error: 'The child was not archived because the subscription price could not be updated.',
    });
  }
}

async function handleEdit(req, res, serviceKey, callerId) {
  const { childId, name, year_group, exam_year } = req.body || {};
  if (typeof name !== 'string') return res.status(400).json({ ok: false, error: 'Name is required' });
  const trimmedName = name.trim().slice(0, 64);
  if (!childId)     return res.status(400).json({ ok: false, error: 'childId is required' });
  if (!trimmedName) return res.status(400).json({ ok: false, error: 'Name is required' });
  if (!['P6', 'P7'].includes(year_group)) return res.status(400).json({ ok: false, error: 'year_group must be P6 or P7' });

  const examYearInt = parseInt(exam_year, 10);
  if (!examYearInt || examYearInt < 2025 || examYearInt > 2040) {
    return res.status(400).json({ ok: false, error: 'Invalid exam year' });
  }

  let authorized = childId === callerId;
  if (!authorized) {
    const ownerRes  = await sbFetch(`profiles?id=eq.${childId}&parent_id=eq.${callerId}&select=id`, 'GET', undefined, serviceKey);
    const ownerRows = ownerRes.ok ? await ownerRes.json() : [];
    authorized = Array.isArray(ownerRows) && ownerRows.length > 0;
  }
  if (!authorized) return res.status(403).json({ ok: false, error: 'Not authorised for this child' });

  const patchRes = await sbFetch(
    `profiles?id=eq.${childId}`, 'PATCH',
    { name: trimmedName, year_group, exam_year: examYearInt, updated_at: new Date().toISOString() },
    serviceKey, { Prefer: 'return=representation' }
  );

  if (!patchRes.ok) {
    const text = await patchRes.text();
    console.error('[child/edit] patch error:', patchRes.status, text.slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Failed to update profile' });
  }

  const rows  = await patchRes.json();
  const child = Array.isArray(rows) ? rows[0] : rows;
  return res.status(200).json({ ok: true, child });
}

async function handleGetParentStats(req, res, serviceKey, callerId) {
  const { childIds } = req.body || {};
  if (!Array.isArray(childIds) || childIds.length === 0) {
    return res.status(400).json({ ok: false, error: 'childIds must be a non-empty array' });
  }

  let family;
  try {
    family = await fetchFamilyProfiles(sbFetch, serviceKey, callerId);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Could not load children' });
  }
  const ownedIds = new Set(family.children.map((c) => c.id));
  ownedIds.add(callerId);
  const verified = childIds.filter((id) => ownedIds.has(id));

  if (verified.length === 0) {
    return res.status(403).json({ ok: false, error: 'No authorised children in request' });
  }

  const idList = verified.join(',');
  const [sessionsRes, progressRes, qrRes] = await Promise.all([
    sbFetch(`sessions?user_id=in.(${idList})&select=id,user_id,score,total_questions,completed_at,session_type,track&order=completed_at.desc`, 'GET', undefined, serviceKey),
    sbFetch(`progress_summary?user_id=in.(${idList})&select=user_id,topics_to_review,last_session_at`, 'GET', undefined, serviceKey),
    sbFetch(`question_results?user_id=in.(${idList})&select=user_id,session_id,topic,correct`, 'GET', undefined, serviceKey),
  ]);

  const sessionsRaw     = sessionsRes.ok ? await sessionsRes.json() : [];
  const sessions        = (Array.isArray(sessionsRaw) ? sessionsRaw : []).filter((s) => s && s.score != null);
  const progress        = progressRes.ok ? await progressRes.json() : [];
  const questionResultsRaw = qrRes.ok    ? await qrRes.json()       : [];
  const questionResults = normalizeQuestionResults(Array.isArray(questionResultsRaw) ? questionResultsRaw : []);

  if (!sessionsRes.ok) console.error('[child/get-parent-stats] sessions error:', sessionsRes.status);
  if (!progressRes.ok) console.error('[child/get-parent-stats] progress error:', progressRes.status);
  if (!qrRes.ok)       console.error('[child/get-parent-stats] question_results error:', qrRes.status);

  return res.status(200).json({ ok: true, sessions, progress, questionResults });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ ok: false, error: 'Server misconfigured' });

  const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return res.status(401).json({ ok: false, error: 'Missing Authorization header' });

  const callerId = await verifyJwt(jwt, serviceKey);
  if (!callerId) return res.status(401).json({ ok: false, error: 'Invalid or expired session' });

  const action = req.query?.action;
  switch (action) {
    case 'add':               return handleAdd(req, res, serviceKey, callerId);
    case 'edit':              return handleEdit(req, res, serviceKey, callerId);
    case 'archive':           return handleArchive(req, res, serviceKey, callerId);
    case 'get-parent-stats':  return handleGetParentStats(req, res, serviceKey, callerId);
    default:                  return res.status(400).json({ ok: false, error: `Unknown action: ${action}` });
  }
}
