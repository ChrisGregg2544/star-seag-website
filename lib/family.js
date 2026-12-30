/* Server-side family lookups used by billing, children, and weekly email. */

import {
  countBillableChildren,
  listBillableChildren,
  monthlyAmountPence,
  formatGbpFromPence,
} from './billing.js';

const PROFILE_SELECT_FULL = 'id,name,year_group,parent_id,parent_email,parent_name,archived_at,free_sprints_used';
const PROFILE_SELECT_SAFE = 'id,name,year_group,parent_id,parent_email,parent_name,free_sprints_used';

export async function fetchFamilyProfiles(sbFetch, serviceKey, parentId) {
  const [ownFull, linkedFull] = await Promise.all([
    sbFetch(`profiles?id=eq.${parentId}&select=${PROFILE_SELECT_FULL}&limit=1`, 'GET', undefined, serviceKey),
    sbFetch(`profiles?parent_id=eq.${parentId}&select=${PROFILE_SELECT_FULL}`, 'GET', undefined, serviceKey),
  ]);

  let ownRes = ownFull;
  let linkedRes = linkedFull;
  if (!ownFull.ok || !linkedFull.ok) {
    [ownRes, linkedRes] = await Promise.all([
      sbFetch(`profiles?id=eq.${parentId}&select=${PROFILE_SELECT_SAFE}&limit=1`, 'GET', undefined, serviceKey),
      sbFetch(`profiles?parent_id=eq.${parentId}&select=${PROFILE_SELECT_SAFE}`, 'GET', undefined, serviceKey),
    ]);
  }

  if (!ownRes.ok || !linkedRes.ok) {
    const err = new Error('Failed to load family profiles');
    err.status = 500;
    throw err;
  }

  const ownRows = await ownRes.json();
  const linkedRows = await linkedRes.json();
  const own = Array.isArray(ownRows) && ownRows[0] ? ownRows[0] : null;
  const linked = Array.isArray(linkedRows) ? linkedRows : [];
  const profiles = [...(own ? [own] : []), ...linked];
  return {
    own,
    linked,
    profiles,
    children: listBillableChildren(parentId, profiles),
    childCount: countBillableChildren(parentId, profiles),
  };
}

export async function fetchParentSubscription(sbFetch, serviceKey, parentId) {
  const full = await sbFetch(
    `parent_subscriptions?parent_id=eq.${parentId}&select=parent_id,subscription_status,trial_end,trial_used,past_due_since,stripe_customer_id,stripe_subscription_id,children_count,updated_at&limit=1`,
    'GET', undefined, serviceKey
  );
  if (full.ok) {
    const rows = await full.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  }
  const basic = await sbFetch(
    `parent_subscriptions?parent_id=eq.${parentId}&select=parent_id,subscription_status,trial_end,stripe_customer_id,stripe_subscription_id,children_count,updated_at&limit=1`,
    'GET', undefined, serviceKey
  );
  if (!basic.ok) {
    const err = new Error('Failed to load subscription');
    err.status = 500;
    throw err;
  }
  const rows = await basic.json();
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export function billingSnapshot(childCount) {
  const n = Math.max(1, childCount || 1);
  const pence = monthlyAmountPence(n);
  return {
    childCount: n,
    amountPence: pence,
    monthlyGbp: formatGbpFromPence(pence),
  };
}

export async function updateStripeSubscriptionAmount({
  stripeKey,
  subscriptionId,
  amountPence,
}) {
  const subRes = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { Authorization: `Bearer ${stripeKey}` },
  });
  const sub = await subRes.json();
  if (!subRes.ok) {
    const err = new Error(sub?.error?.message || 'Could not load Stripe subscription');
    err.status = 502;
    throw err;
  }
  const item = sub?.items?.data?.[0];
  if (!item) {
    const err = new Error('Stripe subscription has no items');
    err.status = 502;
    throw err;
  }
  if (item.price?.unit_amount === amountPence) {
    return { updated: false, subscription: sub };
  }
  const productId = typeof item.price.product === 'string' ? item.price.product : item.price.product?.id;
  const params = new URLSearchParams();
  params.append('items[0][id]', item.id);
  params.append('items[0][price_data][currency]', 'gbp');
  params.append('items[0][price_data][product]', productId);
  params.append('items[0][price_data][recurring][interval]', 'month');
  params.append('items[0][price_data][unit_amount]', String(amountPence));
  // Charge or credit the unused part of the current period immediately.
  params.append('proration_behavior', 'create_prorations');

  const updateRes = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  const updated = await updateRes.json();
  if (!updateRes.ok) {
    const err = new Error(updated?.error?.message || 'Stripe subscription update failed');
    err.status = 502;
    throw err;
  }
  return { updated: true, subscription: updated };
}

export async function upsertChildrenCount(sbFetch, serviceKey, parentId, childCount) {
  const res = await sbFetch(
    'parent_subscriptions',
    'POST',
    { parent_id: parentId, children_count: childCount, updated_at: new Date().toISOString() },
    serviceKey,
    { Prefer: 'resolution=merge-duplicates,return=minimal', on_conflict: 'parent_id' }
  );
  return res.ok;
}
