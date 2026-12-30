-- Pre-launch billing, trials, archive, and webhook idempotency.
-- Additive and non-destructive. Do NOT apply until Chris approves.
-- Application code keeps working before this migration:
--   * archived_at missing  → every child is treated as active
--   * trial_used missing   → inferred from trial_end / Stripe ids
--   * past_due_since missing → grace uses updated_at
--   * past_due status rejected by CHECK → webhook stores active + past_due_since
--   * stripe_webhook_events missing → events still apply; retries stay idempotent
--     because writes set absolute subscription state

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

ALTER TABLE public.parent_subscriptions
  ADD COLUMN IF NOT EXISTS trial_used boolean NOT NULL DEFAULT false;

ALTER TABLE public.parent_subscriptions
  ADD COLUMN IF NOT EXISTS past_due_since timestamptz;

-- Allow past_due as a stored status (7-day grace is enforced in application code).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'parent_subscriptions_subscription_status_check'
      AND conrelid = 'public.parent_subscriptions'::regclass
  ) THEN
    ALTER TABLE public.parent_subscriptions
      DROP CONSTRAINT parent_subscriptions_subscription_status_check;
  END IF;
  ALTER TABLE public.parent_subscriptions
    ADD CONSTRAINT parent_subscriptions_subscription_status_check
    CHECK (subscription_status = ANY (ARRAY[
      'free'::text, 'active'::text, 'trialing'::text, 'cancelled'::text,
      'inactive'::text, 'past_due'::text
    ]));
END $$;

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  id text PRIMARY KEY,
  type text,
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;

-- Mark existing Stripe trials as used so a returning parent cannot start another.
UPDATE public.parent_subscriptions
SET trial_used = true
WHERE trial_used = false
  AND (
    trial_end IS NOT NULL
    OR stripe_subscription_id IS NOT NULL
    OR (stripe_customer_id IS NOT NULL AND subscription_status IN ('cancelled', 'inactive', 'trialing', 'active', 'past_due'))
  );
