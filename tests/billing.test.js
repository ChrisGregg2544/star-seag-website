import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  countBillableChildren,
  listBillableChildren,
  monthlyAmountPence,
  formatGbpFromPence,
  trialEligible,
  checkoutTrialDays,
  allowPromotionCodes,
  trialDaysFromEnv,
  hasPaidAccess,
  subjectForPaperQuestion,
  calcExamYear,
} from '../lib/billing.js';
import {
  checkoutUpdatesFromSession,
  shouldIgnoreStaleCheckout,
  subscriptionUpdatesFromStripe,
} from '../lib/webhook.js';
import { computeBadges } from '../lib/progress.js';

const parentId = 'parent-1';

describe('child counting', () => {
  it('counts the original child stored on the parent profile', () => {
    const profiles = [
      { id: parentId, parent_id: null, year_group: 'P7', name: 'Chris' },
    ];
    assert.equal(countBillableChildren(parentId, profiles), 1);
  });

  it('counts the original child plus linked children', () => {
    const profiles = [
      { id: parentId, parent_id: null, year_group: 'P7' },
      { id: 'child-2', parent_id: parentId, year_group: 'P6' },
      { id: 'child-3', parent_id: parentId, year_group: 'P7' },
    ];
    assert.equal(countBillableChildren(parentId, profiles), 3);
    assert.equal(listBillableChildren(parentId, profiles).length, 3);
  });

  it('does not double-count the parent id', () => {
    const profiles = [
      { id: parentId, parent_id: null, year_group: 'P7' },
      { id: parentId, parent_id: parentId, year_group: 'P7' },
    ];
    assert.equal(countBillableChildren(parentId, profiles), 1);
  });

  it('ignores archived linked children', () => {
    const profiles = [
      { id: parentId, parent_id: null, year_group: 'P6' },
      { id: 'child-2', parent_id: parentId, year_group: 'P6', archived_at: '2026-12-01T00:00:00Z' },
    ];
    assert.equal(countBillableChildren(parentId, profiles), 1);
  });

  it('does not treat a parent profile without a year group as a child', () => {
    const profiles = [
      { id: parentId, parent_id: null, year_group: null },
      { id: 'child-2', parent_id: parentId, year_group: 'P7' },
    ];
    assert.equal(countBillableChildren(parentId, profiles), 1);
  });
});

describe('pricing', () => {
  it('charges £14.99 / £24.99 / £34.99', () => {
    assert.equal(monthlyAmountPence(1), 1499);
    assert.equal(monthlyAmountPence(2), 2499);
    assert.equal(monthlyAmountPence(3), 3499);
    assert.equal(formatGbpFromPence(1499), '14.99');
    assert.equal(formatGbpFromPence(2499), '24.99');
    assert.equal(formatGbpFromPence(3499), '34.99');
  });
});

describe('trial eligibility', () => {
  it('allows a first-time parent', () => {
    assert.equal(trialEligible(null), true);
    assert.equal(checkoutTrialDays(null, { STRIPE_TRIAL_DAYS: '30' }), 30);
  });

  it('blocks a parent who already had a trial or subscription', () => {
    assert.equal(trialEligible({ trial_end: '2026-08-24T00:00:00Z', subscription_status: 'inactive' }), false);
    assert.equal(trialEligible({ subscription_status: 'active', stripe_customer_id: 'cus_1' }), false);
    assert.equal(trialEligible({ subscription_status: 'trialing' }), false);
    assert.equal(trialEligible({ trial_used: true }), false);
    assert.equal(checkoutTrialDays({ trial_used: true }, { STRIPE_TRIAL_DAYS: '30' }), 0);
  });

  it('does not stack promo codes with a trial', () => {
    assert.equal(allowPromotionCodes(7), false);
    assert.equal(allowPromotionCodes(30), false);
    assert.equal(allowPromotionCodes(0), true);
  });

  it('defaults trial length to 7 and reads STRIPE_TRIAL_DAYS', () => {
    assert.equal(trialDaysFromEnv({}), 7);
    assert.equal(trialDaysFromEnv({ STRIPE_TRIAL_DAYS: '30' }), 30);
  });
});

describe('paid access and past_due grace', () => {
  it('grants access for active and trialing', () => {
    assert.equal(hasPaidAccess({ subscription_status: 'active' }), true);
    assert.equal(hasPaidAccess({ subscription_status: 'trialing' }), true);
  });

  it('keeps past_due access for 7 days then removes it', () => {
    const now = new Date('2026-12-30T00:00:00Z');
    assert.equal(hasPaidAccess({
      subscription_status: 'past_due',
      past_due_since: '2026-12-26T00:00:00Z',
    }, now), true);
    assert.equal(hasPaidAccess({
      subscription_status: 'past_due',
      past_due_since: '2026-12-20T00:00:00Z',
    }, now), false);
  });
});

describe('webhook handling', () => {
  it('maps checkout completion from the live subscription status', () => {
    const mapped = checkoutUpdatesFromSession(
      { metadata: { userId: 'u1' }, customer: 'cus_1', subscription: 'sub_1', status: 'complete' },
      { id: 'sub_1', status: 'trialing', trial_end: 1790000000, customer: 'cus_1' }
    );
    assert.equal(mapped.userId, 'u1');
    assert.equal(mapped.status, 'trialing');
    assert.equal(mapped.trialUsed, true);
  });

  it('does not revive a cancelled account from a late checkout event', () => {
    assert.equal(shouldIgnoreStaleCheckout({ subscription_status: 'inactive' }, 'trialing'), true);
    assert.equal(shouldIgnoreStaleCheckout({ subscription_status: 'trialing' }, 'trialing'), false);
  });

  it('records past_due without treating it as fully active forever', () => {
    const updates = subscriptionUpdatesFromStripe({
      id: 'sub_1', status: 'past_due', customer: 'cus_1', trial_end: null,
    });
    assert.equal(updates.subscription_status, 'past_due');
    assert.ok(updates.past_due_since);
  });
});

describe('printable per-question insert mapping', () => {
  it('maps paper question types onto english/maths', () => {
    assert.equal(subjectForPaperQuestion({ n: 1, type: 'mc' }), 'english');
    assert.equal(subjectForPaperQuestion({ n: 22, type: 'Multiple_Choice' }), 'english');
    assert.equal(subjectForPaperQuestion({ n: 28, type: 'written' }), 'english');
    assert.equal(subjectForPaperQuestion({ n: 29, type: 'mc' }), 'maths');
    assert.equal(subjectForPaperQuestion({ n: 56, type: 'Multiple_Choice' }), 'maths');
  });
});

describe('exam year and stage badges', () => {
  it('uses P6 vs P7 exam years', () => {
    const jan = new Date('2026-01-15T00:00:00Z');
    assert.equal(calcExamYear('P7', jan), 2026);
    assert.equal(calcExamYear('P6', jan), 2027);
  });

  it('awards Stage 3 clear once Stage 3 work is complete', () => {
    const sessions = Array.from({ length: 18 }, (_, i) => ({
      completed_at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      score: 10, total_questions: 15, session_type: 'topic_sprint',
    }));
    const badges = computeBadges({ sessions, streak: 1, longestStreak: 1, stage: 3, previousBadges: [] });
    assert.ok(badges.includes('stage_3_clear'));
    assert.equal(badges.includes('stage_4_clear'), false);
  });
});

describe('sunday email child assembly', () => {
  it('includes the original child when no linked children exist', () => {
    const parent = { id: parentId, parent_id: null, year_group: 'P7', name: 'Pupil', parent_email: 'p@example.com' };
    const children = listBillableChildren(parentId, [parent]);
    assert.equal(children.length, 1);
    assert.equal(children[0].id, parentId);
  });
});
