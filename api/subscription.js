/* ══════════════════════════════════════════════════════
   /api/subscription.js
   Consolidated Stripe + subscription endpoints.
   Route via ?action= query param:

     GET  ?action=config              — public trial/price settings
     GET  ?action=check               — check subscription status
     GET  ?action=verify&session_id=  — verify Stripe checkout session
     POST ?action=create              — create Stripe Checkout session
     POST ?action=portal              — create Stripe Customer Portal session
══════════════════════════════════════════════════════ */
import {
  allowPromotionCodes,
  checkoutTrialDays,
  formatGbpFromPence,
  hasPaidAccess,
  monthlyAmountPence,
  publicBillingConfig,
  trialEligible,
} from '../lib/billing.js';
import { fetchFamilyProfiles, fetchParentSubscription } from '../lib/family.js';

export const config = { maxDuration: 15 };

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

async function resolveJwt(jwt, serviceKey) {
  if (!jwt) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${jwt}` },
  });
  if (!r.ok) return null;
  const u = await r.json();
  return u?.id ? { id: u.id, email: u.email || null } : null;
}

function bearer(req) {
  return (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
}

async function requireUser(req, res, serviceKey) {
  const jwt = bearer(req);
  if (!jwt) {
    res.status(401).json({ error: 'Please sign in.' });
    return null;
  }
  const user = await resolveJwt(jwt, serviceKey);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return null;
  }
  return user;
}

async function handleConfig(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  return res.status(200).json(publicBillingConfig());
}

async function handleCheck(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ error: 'Server misconfigured' });

  const user = await requireUser(req, res, serviceKey);
  if (!user) return;

  let row;
  let family;
  try {
    row = await fetchParentSubscription(sbFetch, serviceKey, user.id);
    family = await fetchFamilyProfiles(sbFetch, serviceKey, user.id);
  } catch (err) {
    console.error('[subscription/check] lookup failed:', err.message);
    return res.status(500).json({ error: 'Database query failed' });
  }

  const status = row?.subscription_status || null;
  const subscribed = hasPaidAccess(row);
  const hasBilling = subscribed && !!(row?.stripe_customer_id || row?.stripe_subscription_id);
  const childCount = Math.max(1, family.childCount || 1);
  const amountPence = monthlyAmountPence(childCount);
  const cfg = publicBillingConfig();
  const eligible = trialEligible(row);

  return res.status(200).json({
    subscribed,
    status,
    hasBilling,
    trialEnd: row?.trial_end || null,
    trialEligible: eligible,
    trialDays: eligible ? cfg.trialDays : 0,
    childCount,
    monthlyGbp: formatGbpFromPence(amountPence),
    amountPence,
    pastDue: status === 'past_due' || !!row?.past_due_since,
  });
}

async function handleVerify(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const stripeKey  = process.env.STRIPE_SECRET_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!stripeKey || !serviceKey) return res.status(500).json({ error: 'Server misconfigured' });

  const user = await requireUser(req, res, serviceKey);
  if (!user) return;

  const sessionId = req.query.session_id;
  if (!sessionId || !sessionId.startsWith('cs_')) {
    return res.status(400).json({ error: 'Invalid session_id' });
  }

  const stripeRes = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${sessionId}?expand[]=subscription`,
    { headers: { Authorization: `Bearer ${stripeKey}` } }
  );

  if (!stripeRes.ok) {
    const txt = await stripeRes.text();
    console.error('[subscription/verify] Stripe fetch failed:', txt.slice(0, 200));
    return res.status(502).json({ error: 'Failed to verify session with Stripe' });
  }

  const session    = await stripeRes.json();
  const ownerId    = session.metadata?.userId || session.client_reference_id || null;
  if (!ownerId || ownerId !== user.id) {
    return res.status(403).json({ error: 'This checkout session does not belong to the signed-in account' });
  }

  const sub        = session.subscription;
  const customerId = session.customer;
  const subId      = typeof sub === 'string' ? sub : sub?.id;
  const subStatus  = typeof sub === 'object' ? sub?.status : null;

  let status = 'inactive';
  if (subStatus === 'trialing') status = 'trialing';
  else if (subStatus === 'active') status = 'active';
  else if (subStatus === 'past_due') status = 'past_due';

  const subscribed = hasPaidAccess({ subscription_status: status, past_due_since: status === 'past_due' ? new Date().toISOString() : null });
  const trialEnd   = (typeof sub === 'object' && sub?.trial_end)
    ? new Date(sub.trial_end * 1000).toISOString()
    : null;

  if (subscribed) {
    let family;
    try { family = await fetchFamilyProfiles(sbFetch, serviceKey, user.id); }
    catch (_) { family = { childCount: 1 }; }

    const updates = {
      parent_id:              user.id,
      subscription_status:    status === 'past_due' ? 'past_due' : status,
      stripe_customer_id:     customerId,
      stripe_subscription_id: subId,
      children_count:         Math.max(1, family.childCount || 1),
      updated_at:             new Date().toISOString(),
      ...(trialEnd ? { trial_end: trialEnd, trial_used: true } : {}),
    };

    let subRes = await sbFetch('parent_subscriptions', 'POST', updates, serviceKey,
      { Prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!subRes.ok) {
      const txt = await subRes.text();
      if (/trial_used|past_due|column|schema cache|check/i.test(txt)) {
        const fallback = { ...updates };
        delete fallback.trial_used;
        if (fallback.subscription_status === 'past_due') fallback.subscription_status = 'active';
        subRes = await sbFetch('parent_subscriptions', 'POST', fallback, serviceKey,
          { Prefer: 'resolution=merge-duplicates,return=minimal' });
      }
      if (!subRes.ok) {
        console.error('[subscription/verify] parent_subscriptions upsert failed:', (await subRes.text()).slice(0, 200));
        return res.status(500).json({ error: 'Could not save subscription status' });
      }
    }
  }

  return res.status(200).json({ subscribed, status });
}

async function handleCreate(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const secretKey  = process.env.STRIPE_SECRET_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secretKey)  return res.status(500).json({ error: 'Payment configuration error' });
  if (!serviceKey) return res.status(500).json({ error: 'Server misconfigured' });

  const user = await requireUser(req, res, serviceKey);
  if (!user) return;

  let family;
  let existing;
  try {
    family = await fetchFamilyProfiles(sbFetch, serviceKey, user.id);
    existing = await fetchParentSubscription(sbFetch, serviceKey, user.id);
  } catch (err) {
    console.error('[subscription/create] lookup failed:', err.message);
    return res.status(500).json({ error: 'Could not load account billing details' });
  }

  if (hasPaidAccess(existing) || existing?.subscription_status === 'active' || existing?.subscription_status === 'trialing') {
    return res.status(409).json({ error: 'This account already has an active subscription. Use Manage subscription to make changes.' });
  }

  const totalChildren = Math.max(1, family.childCount || 1);
  const amountPence   = monthlyAmountPence(totalChildren);
  const amountGbp     = formatGbpFromPence(amountPence);
  const trialDays     = checkoutTrialDays(existing);

  try {
    const priceId = process.env.STRIPE_PRICE_ID;
    let productId = null;

    if (priceId) {
      const priceRes = await fetch(`https://api.stripe.com/v1/prices/${priceId}`, {
        headers: { Authorization: `Bearer ${secretKey}` },
      });
      if (priceRes.ok) {
        const priceObj = await priceRes.json();
        productId = priceObj.product;
      }
    }

    if (!productId) {
      return res.status(500).json({ error: 'Price configuration error' });
    }

    const params = new URLSearchParams();
    params.append('mode',                    'subscription');
    params.append('payment_method_types[]',  'card');
    params.append('client_reference_id',     user.id);
    params.append('metadata[userId]',        user.id);
    params.append('subscription_data[metadata][userId]', user.id);
    params.append('line_items[0][price_data][currency]',            'gbp');
    params.append('line_items[0][price_data][product]',             productId);
    params.append('line_items[0][price_data][recurring][interval]', 'month');
    params.append('line_items[0][price_data][unit_amount]',         String(amountPence));
    params.append('line_items[0][quantity]',                        '1');

    if (trialDays > 0) {
      params.append('subscription_data[trial_period_days]', String(trialDays));
    }
    if (allowPromotionCodes(trialDays)) {
      params.append('allow_promotion_codes', 'true');
    }

    params.append('success_url', 'https://www.staraitutor.co.uk/dashboard.html?checkout=success&session_id={CHECKOUT_SESSION_ID}');
    params.append('cancel_url',  'https://www.staraitutor.co.uk/pricing.html?checkout=cancelled');

    if (existing?.stripe_customer_id) {
      params.append('customer', existing.stripe_customer_id);
    } else if (user.email) {
      params.append('customer_email', user.email);
    }

    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const session = await response.json();
    if (!response.ok) {
      console.error('[subscription/create] Stripe error:', session.error);
      return res.status(500).json({ error: session.error?.message || 'Stripe error' });
    }

    console.log(`[subscription/create] session ${session.id} created for parent ${user.id} at £${amountGbp}/month trialDays=${trialDays}`);
    return res.status(200).json({ url: session.url, trialDays, childCount: totalChildren, monthlyGbp: amountGbp });

  } catch (err) {
    console.error('[subscription/create] error:', err.message);
    return res.status(500).json({ error: err.message || 'Failed to create checkout session' });
  }
}

async function handlePortal(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const secretKey  = process.env.STRIPE_SECRET_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secretKey)  return res.status(500).json({ error: 'Payment configuration error' });
  if (!serviceKey) return res.status(500).json({ error: 'Server misconfigured' });

  const user = await requireUser(req, res, serviceKey);
  if (!user) return;

  let row;
  try {
    row = await fetchParentSubscription(sbFetch, serviceKey, user.id);
  } catch (err) {
    console.error('[subscription/portal] lookup failed:', err.message);
    return res.status(500).json({ error: 'Could not load billing account' });
  }

  const customerId = row?.stripe_customer_id;
  if (!customerId) {
    return res.status(404).json({ error: 'No Stripe customer found for this account' });
  }

  try {
    const portalParams = new URLSearchParams();
    portalParams.append('customer',   customerId);
    portalParams.append('return_url', 'https://www.staraitutor.co.uk/dashboard.html');

    const portalRes = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: portalParams.toString(),
    });

    const session = await portalRes.json();
    if (!portalRes.ok) return res.status(500).json({ error: session.error?.message || 'Stripe error' });

    console.log('[subscription/portal] session created for parent:', user.id);
    return res.status(200).json({ url: session.url });

  } catch (err) {
    console.error('[subscription/portal] error:', err.message);
    return res.status(500).json({ error: err.message || 'Failed to create portal session' });
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = req.query.action;
  switch (action) {
    case 'config': return handleConfig(req, res);
    case 'check':  return handleCheck(req, res);
    case 'verify': return handleVerify(req, res);
    case 'create': return handleCreate(req, res);
    case 'portal': return handlePortal(req, res);
    default:       return res.status(400).json({ error: `Unknown action: ${action}` });
  }
}
