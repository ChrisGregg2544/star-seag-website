/* Stripe webhook state mapping. Pure helpers are unit-tested; DB writes live
   in api/stripe-webhook.js so tests never call live Stripe. */

import {
  hasPaidAccess,
  mapStripeSubscriptionStatus,
} from './billing.js';

export function checkoutUpdatesFromSession(session, subscription) {
  const sub = subscription && typeof subscription === 'object' ? subscription : null;
  const stripeStatus = sub?.status || (session?.payment_status === 'no_payment_required' ? 'trialing' : null);
  let status = mapStripeSubscriptionStatus(stripeStatus);
  if (!stripeStatus && session?.status === 'complete' && session?.mode === 'subscription') {
    status = session.payment_status === 'paid' ? 'active' : 'trialing';
  }
  const trialEnd = sub?.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
  return {
    userId: session?.metadata?.userId || session?.client_reference_id || sub?.metadata?.userId || null,
    customerId: session?.customer || sub?.customer || null,
    subscriptionId: (typeof session?.subscription === 'string' ? session.subscription : sub?.id) || null,
    status,
    trialEnd,
    trialUsed: status === 'trialing' || !!trialEnd,
  };
}

export function subscriptionUpdatesFromStripe(sub, previous = null) {
  const mapped = mapStripeSubscriptionStatus(sub?.status);
  const trialEnd = sub?.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
  const updates = {
    subscription_status: mapped,
    stripe_subscription_id: sub?.id || null,
    stripe_customer_id: typeof sub?.customer === 'string' ? sub.customer : sub?.customer?.id || null,
    trial_end: trialEnd,
    updated_at: new Date().toISOString(),
  };
  if (mapped === 'trialing' || trialEnd) updates.trial_used = true;
  if (mapped === 'past_due') {
    updates.past_due_since = previous?.past_due_since || new Date().toISOString();
  } else {
    updates.past_due_since = null;
  }
  if (mapped === 'inactive') {
    updates.stripe_subscription_id = null;
  }
  return updates;
}

export function shouldIgnoreStaleCheckout(existing, incomingStatus) {
  if (!existing) return false;
  const current = existing.subscription_status;
  // A late checkout.session.completed must not revive a cancelled account
  // or overwrite a newer past_due/active state with a hardcoded trial.
  if ((current === 'inactive' || current === 'cancelled') && incomingStatus === 'trialing') return true;
  if (current === 'active' && incomingStatus === 'trialing') return true;
  return false;
}

export function accessAfterWebhook(row) {
  return hasPaidAccess(row);
}
