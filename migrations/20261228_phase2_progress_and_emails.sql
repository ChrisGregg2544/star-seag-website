-- Phase 2: persisted stars / streaks / badges / stage + weekly email nudge state.
-- Additive and non-destructive. Safe to run before or after the JS deploy:
-- application code retries without these columns if they are not present yet.
--
-- Apply in the Supabase SQL editor once this PR is approved.
-- Do not drop or rewrite existing progress_summary / parent_subscriptions columns.

-- ── progress_summary ────────────────────────────────────────────────────────
-- current_streak already exists (integer, default 0). Leave it in place.

ALTER TABLE public.progress_summary
  ADD COLUMN IF NOT EXISTS stars integer NOT NULL DEFAULT 0;

ALTER TABLE public.progress_summary
  ADD COLUMN IF NOT EXISTS longest_streak integer NOT NULL DEFAULT 0;

ALTER TABLE public.progress_summary
  ADD COLUMN IF NOT EXISTS current_stage integer NOT NULL DEFAULT 1;

ALTER TABLE public.progress_summary
  ADD COLUMN IF NOT EXISTS badges jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Keep stage inside the 1–4 journey even if a later writer sends a bad value.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'progress_summary_current_stage_check'
      AND conrelid = 'public.progress_summary'::regclass
  ) THEN
    ALTER TABLE public.progress_summary
      ADD CONSTRAINT progress_summary_current_stage_check
      CHECK (current_stage BETWEEN 1 AND 4);
  END IF;
END $$;

-- ── parent_subscriptions ────────────────────────────────────────────────────

ALTER TABLE public.parent_subscriptions
  ADD COLUMN IF NOT EXISTS quiet_weeks_nudged integer NOT NULL DEFAULT 0;

ALTER TABLE public.parent_subscriptions
  ADD COLUMN IF NOT EXISTS last_weekly_email_at timestamptz;

-- ── Optional backfill (safe to skip) ────────────────────────────────────────
-- Defaults already cover new columns. The next completed session recomputes
-- stars, streaks, badges, and stage from the child's sessions. Until then,
-- dashboard-data.js and dashboard.html fall back to computing from sessions
-- when stars = 0 / badges = [] on a child who already has history.
--
-- If you want longest_streak seeded from the existing current_streak:
--
-- UPDATE public.progress_summary
-- SET longest_streak = GREATEST(COALESCE(longest_streak, 0), COALESCE(current_streak, 0))
-- WHERE COALESCE(current_streak, 0) > COALESCE(longest_streak, 0);
