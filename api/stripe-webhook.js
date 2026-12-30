/* ══════════════════════════════════════════════════════
   /api/stripe-webhook.js
   Handles Stripe events and syncs subscription state to
   parent_subscriptions. Does not write billing columns on profiles.
══════════════════════════════════════════════════════ */

import crypto from 'crypto';
import { fetchFamilyProfiles } from '../lib/family.js';
import {
  checkoutUpdatesFromSession,
  shouldIgnoreStaleCheckout,
  subscriptionUpdatesFromStripe,
} from '../lib/webhook.js';

export const config = { api: { bodyParser: false } };

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';

async function getRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end',  () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifyStripeSignature(rawBody, sigHeader, secret) {
  const parts = sigHeader.split(',').reduce((acc, part) => {
    const [key, val] = part.split('=');
    acc[key.trim()] = val;
    return acc;
  }, {});

  const timestamp = parts['t'];
  const signature = parts['v1'];
  if (!timestamp || !signature) return false;

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp, 10)) > 300) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(signature, 'hex')
    );
  } catch {
    return false;
  }
}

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

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

async function alreadyProcessed(serviceKey, eventId) {
  const res = await sbFetch(
    `stripe_webhook_events?id=eq.${encodeURIComponent(eventId)}&select=id&limit=1`,
    'GET', undefined, serviceKey
  );
  if (!res.ok) return false; // table missing — continue without dedup
  const rows = await readJson(res);
  return Array.isArray(rows) && rows.length > 0;
}

async function markProcessed(serviceKey, event) {
  const res = await sbFetch(
    'stripe_webhook_events',
    'POST',
    { id: event.id, type: event.type },
    serviceKey,
    { Prefer: 'return=minimal' }
  );
  if (!res.ok) {
    const txt = await res.text();
    if (!/duplicate|unique|stripe_webhook_events|schema cache|does not exist/i.test(txt)) {
      console.warn('[webhook] could not record event id:', txt.slice(0, 160));
    }
  }
}

async function loadSubByParent(serviceKey, parentId) {
  const res = await sbFetch(
    `parent_subscriptions?parent_id=eq.${parentId}&select=*&limit=1`,
    'GET', undefined, serviceKey
  );
  if (!res.ok) throw new Error('parent_subscriptions lookup failed');
  const rows = await readJson(res);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function loadSubByCustomer(serviceKey, customerId) {
  if (!customerId) return null;
  const res = await sbFetch(
    `parent_subscriptions?stripe_customer_id=eq.${encodeURIComponent(customerId)}&select=*&limit=1`,
    'GET', undefined, serviceKey
  );
  if (!res.ok) throw new Error('parent_subscriptions customer lookup failed');
  const rows = await readJson(res);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function upsertParentSub(serviceKey, parentId, updates) {
  const payload = { parent_id: parentId, ...updates, updated_at: new Date().toISOString() };
  let res = await sbFetch(
    'parent_subscriptions',
    'POST',
    payload,
    serviceKey,
    { Prefer: 'resolution=merge-duplicates,return=minimal' }
  );
  if (!res.ok) {
    const txt = await res.text();
    if (/trial_used|past_due_since|past_due|column|schema cache|check constraint/i.test(txt)) {
      const fallback = { ...payload };
      delete fallback.trial_used;
      delete fallback.past_due_since;
      if (fallback.subscription_status === 'past_due') fallback.subscription_status = 'active';
      res = await sbFetch(
        'parent_subscriptions',
        'POST',
        fallback,
        serviceKey,
        { Prefer: 'resolution=merge-duplicates,return=minimal' }
      );
      if (!res.ok) {
        const txt2 = await res.text();
        throw new Error('parent_subscriptions upsert failed: ' + txt2.slice(0, 180));
      }
      return;
    }
    throw new Error('parent_subscriptions upsert failed: ' + txt.slice(0, 180));
  }
}

async function patchParentSubByCustomer(serviceKey, customerId, updates) {
  const res = await sbFetch(
    `parent_subscriptions?stripe_customer_id=eq.${encodeURIComponent(customerId)}`,
    'PATCH',
    { ...updates, updated_at: new Date().toISOString() },
    serviceKey,
    { Prefer: 'return=representation' }
  );
  if (!res.ok) {
    const txt = await res.text();
    if (/trial_used|past_due_since|past_due|column|schema cache|check constraint/i.test(txt)) {
      const fallback = { ...updates };
      delete fallback.trial_used;
      delete fallback.past_due_since;
      if (fallback.subscription_status === 'past_due') fallback.subscription_status = 'active';
      const retry = await sbFetch(
        `parent_subscriptions?stripe_customer_id=eq.${encodeURIComponent(customerId)}`,
        'PATCH',
        { ...fallback, updated_at: new Date().toISOString() },
        serviceKey,
        { Prefer: 'return=representation' }
      );
      if (!retry.ok) throw new Error('parent_subscriptions patch failed: ' + (await retry.text()).slice(0, 180));
      const rows = await readJson(retry);
      return Array.isArray(rows) ? rows : [];
    }
    throw new Error('parent_subscriptions patch failed: ' + txt.slice(0, 180));
  }
  const rows = await readJson(res);
  return Array.isArray(rows) ? rows : [];
}

async function childrenCountFor(serviceKey, parentId) {
  try {
    const family = await fetchFamilyProfiles(sbFetch, serviceKey, parentId);
    return Math.max(1, family.childCount || 1);
  } catch {
    return 1;
  }
}

async function fetchStripeSubscription(subscriptionId) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !subscriptionId) return null;
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return null;
  return res.json();
}

export async function processStripeEvent(event, serviceKey) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      let subscription = null;
      const subId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
      if (subId) subscription = await fetchStripeSubscription(subId);
      const mapped = checkoutUpdatesFromSession(session, subscription || session.subscription);
      if (!mapped.userId) {
        throw new Error('checkout.session.completed missing userId metadata');
      }
      const existing = await loadSubByParent(serviceKey, mapped.userId);
      if (shouldIgnoreStaleCheckout(existing, mapped.status)) {
        console.log('[webhook] ignoring stale checkout for', mapped.userId);
        return;
      }
      const children_count = await childrenCountFor(serviceKey, mapped.userId);
      await upsertParentSub(serviceKey, mapped.userId, {
        subscription_status: mapped.status,
        stripe_customer_id: mapped.customerId,
        stripe_subscription_id: mapped.subscriptionId,
        trial_end: mapped.trialEnd,
        trial_used: mapped.trialUsed || existing?.trial_used || false,
        children_count,
        past_due_since: mapped.status === 'past_due' ? (existing?.past_due_since || new Date().toISOString()) : null,
      });
      return;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const sub = event.data.object;
      const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
      const parentId = sub.metadata?.userId || null;
      let existing = await loadSubByCustomer(serviceKey, customerId);
      if (!existing && parentId) existing = await loadSubByParent(serviceKey, parentId);
      const updates = subscriptionUpdatesFromStripe(sub, existing);
      const ownerId = existing?.parent_id || parentId;
      if (!ownerId) {
        throw new Error('subscription event arrived before customer was linked and no userId metadata was present');
      }
      updates.children_count = await childrenCountFor(serviceKey, ownerId);
      await upsertParentSub(serviceKey, ownerId, updates);
      return;
    }

    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
      const parentId = sub.metadata?.userId || null;
      const updates = {
        subscription_status: 'inactive',
        stripe_subscription_id: null,
        past_due_since: null,
      };
      if (customerId) {
        const patched = await patchParentSubByCustomer(serviceKey, customerId, updates);
        if (patched.length) return;
      }
      if (parentId) {
        await upsertParentSub(serviceKey, parentId, updates);
        return;
      }
      throw new Error('subscription.deleted could not be matched to a parent');
    }

    case 'invoice.payment_failed': {
      const invoice = event.data.object;
      const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
      if (!customerId) return;
      const existing = await loadSubByCustomer(serviceKey, customerId);
      if (!existing) return;
      await upsertParentSub(serviceKey, existing.parent_id, {
        subscription_status: 'past_due',
        past_due_since: existing.past_due_since || new Date().toISOString(),
      });
      return;
    }

    case 'invoice.paid': {
      const invoice = event.data.object;
      const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
      if (!customerId) return;
      const existing = await loadSubByCustomer(serviceKey, customerId);
      if (!existing) return;
      if (existing.subscription_status === 'past_due' || existing.past_due_since) {
        await upsertParentSub(serviceKey, existing.parent_id, {
          subscription_status: 'active',
          past_due_since: null,
        });
      }
      return;
    }

    default:
      console.log('[webhook] unhandled event type:', event.type);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const webhookSecret  = process.env.STRIPE_WEBHOOK_SECRET;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!webhookSecret || !serviceRoleKey) {
    console.error('[webhook] missing env vars');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  const rawBody   = await getRawBody(req);
  const sigHeader = req.headers['stripe-signature'];
  if (!sigHeader) {
    return res.status(400).json({ error: 'No signature' });
  }

  const valid = verifyStripeSignature(rawBody.toString('utf8'), sigHeader, webhookSecret);
  if (!valid) {
    return res.status(400).json({ error: 'Invalid signature' });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  try {
    if (event.id && await alreadyProcessed(serviceRoleKey, event.id)) {
      return res.status(200).json({ received: true, duplicate: true });
    }
    await processStripeEvent(event, serviceRoleKey);
    if (event.id) await markProcessed(serviceRoleKey, event);
    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('[webhook] handler error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}
