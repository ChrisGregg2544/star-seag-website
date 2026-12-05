# STAR AI Tutor — CLAUDE.md Master Handover
Last updated: 28 April 2026
Project: SEAG Transfer Test prep platform for Northern Ireland P6/P7 pupils (ages 10-11)
URL: https://star-seag-website.vercel.app
Repo: ChrisGregg2544/star-seag-website
Stack: Plain HTML/JS, Vercel serverless, Anthropic API, Supabase, Stripe

---

## CREDENTIALS & CONFIG
- Supabase URL: https://iutcgogmxhaqgaxkznxu.supabase.co
- Supabase anon key: in .env as SUPABASE_ANON_KEY
- Supabase service role key: in .env as SUPABASE_SERVICE_ROLE_KEY
- Anthropic API key: in .env as ANTHROPIC_API_KEY (model: claude-sonnet-4-20250514)
- GA4: G-JK4ZG1FSY7
- Support email: staraitutor.support@gmail.com
- Stripe keys: STRIPE_SECRET_KEY, STRIPE_PRICE_ID, STRIPE_WEBHOOK_SECRET in Vercel dashboard
- Google OAuth Client ID: 1097186900806-6ldsruf3aeqo8ebvrqm9c5mgcselcpsr.apps.googleusercontent.com
- Supabase callback URL: https://iutcgogmxhaqgaxkznxu.supabase.co/auth/v1/callback
- Test accounts: andrewsandgregg@gmail.com, bigfishholidayhomes@gmail.com
- Facebook: https://www.facebook.com/share/1DGKfvGo9b/

CRITICAL: Never paste API keys in Claude Code chat — only in terminal with ! prefix.
Keys have been rotated multiple times due to accidental exposure.
Supabase JS CDN pinned to 2.39.3 — do not upgrade without testing.

---

## ARCHITECTURE

### Core Principle
All questions are pre-seeded in Supabase. There is NO live AI question 
generation during student sessions. This was a deliberate decision to 
eliminate Vercel 60s timeouts, Anthropic rate limits, and per-mock costs.

### Key Pattern: Server-Side Supabase Writes
Direct Supabase writes from the browser are blocked by RLS even with 
the anon key. ALL Supabase UPDATE/INSERT operations go through Vercel 
serverless functions:
- /api/update-verdict.js — updates validator_verdict, validated, source on questions table
- /api/save-feedback.js — inserts rows into validator_feedback table
Both use SUPABASE_SERVICE_KEY from Vercel env vars.

### Supabase JS Client in Browser
- Use anon key for all reads
- Never use service role key in browser (Supabase blocks it silently — returns 204 but writes nothing)
- All writes go through /api/ serverless functions

### AI Marking
Only written answer questions use live AI. /api/mark-written.js calls 
claude-haiku-4-5 (fast/cheap). MC questions use client-side matching.

---

## DATABASE SCHEMA

### questions table
```sql
id uuid primary key
subject text          -- 'english' or 'maths'
topic text            -- lowercase, see topics list below
year_group text       -- 'P6' or 'P7'
difficulty int        -- 1-5
question_type text    -- 'Multiple_Choice' or 'written'
question_text text
options jsonb         -- {"A":"...","B":"...","C":"...","D":"...","E":"..."} or null
                      -- punctuation/spelling use N not E as 5th key
correct_answer text   -- single letter A/B/C/D/E/N
explanation text
validated boolean     -- true = approved for student use
source text           -- 'ai_generated', 'catapult_test', 'rejected'
passage text          -- full sentence for punctuation; reading passage for comprehension
passage_id uuid       -- links to passages table for comprehension sets
diagram text          -- inline SVG string or null
times_used int        -- incremented when served to student
validator_verdict text -- 'pass', 'warn', 'fail', or null
validator_reason text
created_at timestamptz
```

### passages table
Comprehension passages. Each passage links to exactly 7 MC + 6 written questions.
20 passages total: 10 P6, 10 P7.

### validator_feedback table
Stores human review decisions to train future validator runs.
```sql
id uuid
question_id uuid
original_result text   -- AI's verdict: PASS/WARN/FAIL
original_flags text[]
your_decision text     -- human override: PASS/WARN/FAIL
reason text            -- human explanation (feeds back into validator prompt)
created_at timestamptz
```

### profiles table
User accounts. Key columns:
id, name, year_group, subscription_status, stripe_customer_id, 
stripe_subscription_id, trial_end, sessions_per_week, exam_year, 
onboarded, onboarding_tour_complete, free_sprints_used, study_phase,
weeks_to_exam, created_at, updated_at

### Other tables
- student_question_history — tracks questions seen per student
- sessions — completed mock/sprint sessions (session_type: 'full_mock' or 'topic_sprint')
- question_results — per-question results per session; includes question_id (uuid, references questions)
- progress_summary — latest score/topics per student

### RLS Policies (questions table)
- "Public can read validated questions" — SELECT WHERE validated=true
- "Anon can read all questions" — SELECT (unrestricted)
- "Anon can update validator fields" — UPDATE TO anon (for times_used)
- "Service role full access" — ALL
- GRANT UPDATE, INSERT on validator_feedback TO anon (applied)

---

## FILE INVENTORY

### Student-facing pages
| File | Purpose | Status |
|------|---------|--------|
| index.html | Landing page | ✅ Live |
| login.html | Auth — routes to onboarding or dashboard | ✅ Live |
| onboarding.html | 5-step new user setup | ✅ Live |
| dashboard.html | Student home — mock + study buttons | ✅ Live |
| mock.html | Full 56-question SEAG mock from DB | ✅ Live |
| study.html | Topic-based study mode from DB | ✅ Live |
| topic-sprint.html | Topic picker (redirects to study.html) | ✅ Live |
| pricing.html | Stripe paywall | ✅ Live |
| signup.html | Registration with Supabase auth | ✅ Live |
| parent.html | Parent portal (legacy/incomplete — superseded by parent-dashboard.html) | ⚠️ Unused |
| parent-dashboard.html | Parent portal — per-child progress, sessions, weak topics | ✅ Live |
| add-child.html | Add Child form for parents — name + year group, posts to api/add-child | ✅ Live |
| privacy.html | Privacy policy | ✅ Live |
| terms.html | Terms of service | ✅ Live |

### Admin/tooling pages (not linked from nav, password protected)
| File | Purpose |
|------|---------|
| validate.html | AI auto-validator for question bank — password: STAR2026admin |
| review.html | Manual review of WARN/FAIL questions — password: STAR2026admin |
| test-diagrams.html | Visual test for diagram-generator.js |

### Serverless functions (/api/)
| File | Purpose |
|------|---------|
| generate-questions.js | Legacy live generation — not used for mocks anymore |
| mark-written.js | AI marking for written answers (haiku) |
| update-verdict.js | Server-side question verdict update |
| save-feedback.js | Server-side validator feedback insert |
| create-checkout.js | Stripe checkout session |
| stripe-webhook.js | Stripe subscription status handler |
| get-parent-stats.js | Returns sessions + progress for all of a parent's children (service role) |
| save-session.js | Saves completed sprint/mock session server-side (service role) |
| add-child.js | Creates new child profile row with parent_id (JWT-verified, service role) |

### Scripts (run locally, not deployed)
| File | Purpose |
|------|---------|
| seed-questions.js | Batch generate + insert questions to Supabase |
| reseed-diagrams.js | Regenerate SVG diagrams for existing questions |
| find-duplicates.js | Detects and removes duplicate questions from the validated bank. Run after every seed run. Use --delete flag to remove duplicates automatically. Compares: passage field for punctuation/spelling, question_text+passage_id for comprehension, first 80 chars of question_text for all other topics. |
| insert-catapult-test.mjs | Insert real Catapult Papers questions (validator training) |
| test-mock-assembly.mjs | Test full paper assembly without inserting |

### Key JS files
| File | Purpose |
|------|---------|
| diagram-generator.js | Generates inline SVG diagrams |
| cookie-consent.js | GDPR cookie consent (gates GA4) |
| tour.js | Onboarding overlay |

---

## MOCK PAPER FORMAT (56 questions)
| Section | Topic | Count | Notes |
|---------|-------|-------|-------|
| Q1–5 | Punctuation | 5 | Options A/B/C/D/N — find mistake in segment |
| Q6–10 | Grammar | 5 | Options A/B/C/D/E — choose best word |
| Q11–15 | Spelling | 5 | Options A/B/C/D/N — find misspelled word |
| Q16–22 | Comprehension MC | 7 | Same passage, options A/B/C/D/E |
| Q23–28 | Comprehension Written | 6 | Same passage, free text, AI marked |
| Q29–35 | Arithmetic | 7 | MC |
| Q36–42 | Geometry | 7 | MC, diagrams |
| Q43–48 | Fractions/Decimals | 6 | MC |
| Q49–52 | Measurement | 4 | MC |
| Q53–54 | Statistics | 2 | MC, diagrams |
| Q55–56 | Algebra/Sequences | 2 | MC |

Plus 10 practice questions before main paper (excluded from main pool).

CRITICAL: Punctuation/spelling use N (not E) as 5th option key.
This must be enforced at seed, validate, and display layers.

---

## DIAGRAM SYSTEM

### diagram-generator.js
generateDiagram(type, options) returns inline SVG string (280×180px).
Supported types: triangle, shape, angle, net, fraction-grid, bar-chart, 
line-graph, pictogram, number-line, measurement-scale, coordinate-grid,
cuboid, pie-chart

### Shape subtypes
- triangle: scalene, equilateral, isosceles, right-angled
- shape: rectangle, square, parallelogram, rhombus, trapezium, pentagon, hexagon, octagon
- angle: single, straight-line, around-point
- measurement-scale: ruler, thermometer, weighing-dial

### Measurement extraction
seed-questions.js uses extractMeasurements() and extractAngles() helpers 
to pull dimensions from question text and pass to generateDiagram().
reseed-diagrams.js regenerates SVGs for existing questions.

### Style
- Shape fill: #EEF4FF (blue tint)
- Shape stroke: #2563EB
- Labels/annotations: #DB2777 (pink)
- Purple accents: #7C3AED

---

## VALIDATOR SYSTEM

### validate.html
- Connects via form: Supabase URL + anon key + Anthropic API key
- Fetches unvalidated questions (validator_verdict IS NULL)
- Sends each question to Claude for PASS/WARN/FAIL verdict
- PASS → api/update-verdict (validated=true, verdict=pass)
- WARN → api/update-verdict (verdict=warn, stays unvalidated)
- FAIL → api/update-verdict (source=rejected, verdict=fail)
- Auto-run mode: 2 second delay between questions

### Validator feedback learning
- review.html captures human decisions + reasons → api/save-feedback
- validate.html fetches last 20 labelled feedback rows before each session
- Feedback injected into Claude prompt as few-shot examples
- This improves validator calibration over time

### review.html
- Shows all questions with validator_verdict = warn or fail
- Keyboard shortcuts: A (approve), R (reject), S (skip)
- Approve/reject calls api/update-verdict server-side
- Feedback form slides in after each decision (optional reason)

---

## CURRENT QUESTION BANK STATE (April 2026)
- Total validated: 1,156
- All topics healthy (35–79 per topic per year group)
- Catapult questions removed from DB and repo
- find-duplicates.js added as maintenance tool (run after every seed)
- Duplicate prevention prompts added to seed-questions.js

Topics covered: punctuation, grammar, spelling, vocabulary, 
comprehension_mc, comprehension_written, arithmetic, geometry,
fractions_decimals, measurement, statistics, algebra_sequences

---

## COMPLETED THIS SESSION (April 2026)

- ✅ Diagram measurements not showing — FIXED (extractMeasurements/extractAngles added to seed-questions.js, reseed-diagrams.js run against all 32 validated questions with diagrams)
- ✅ Cuboid diagram type — DONE (diagram-generator.js, isometric projection with dashed hidden edges, pink labels)
- ✅ Pie-chart diagram type — DONE (diagram-generator.js, proportional segments, % labels, legend)
- ✅ Validator auto-run — DONE (938 approved, 85 rejected, 0 pending)
- ✅ Manual WARN/FAIL review — DONE (all 131 FAILs processed: bulk_reject.sql, fix_needed.sql, manual_review_fixes.sql applied)
- ✅ Validator feedback system — DONE (see section below)
- ✅ Parent dashboard — DONE (parent-dashboard.html: per-child progress cards, sessions, avg score, weak topics, orange/cream theme)
- ✅ Add Child flow — DONE (add-child.html: name + year group form; api/add-child.js: JWT-verified insert with parent_id; both "+ Add Child" buttons updated)
- ✅ Security audit — DONE (no service role key or Anthropic key leaks in client code; all auth-required pages redirect to login)
- ✅ Stale anon key in star-chat.html — FIXED (updated to match current key used across all other pages)
- ✅ Admin tool password protection — DONE (validate.html + review.html now prompt for "STAR2026admin" on load; wrong answer redirects to index.html)

## COMPLETED THIS SESSION (28 April 2026)

- ✅ Stripe parent billing — FIXED end-to-end (dynamic price_data inline, no pre-created price IDs). First child is now £14.99 (1499 pence) + £10 each additional.
- ✅ Dynamic pricing display — pricing.html now fetches child count and shows live calculated price + breakdown
- ✅ Pricing transparency on add-child.html — info box before form showing current cost and new cost after adding; success message shows new monthly amount
- ✅ Stripe webhook database sync — FIXED (was using NEXT_PUBLIC_SUPABASE_URL which wasn't set → silent 500; now writes to BOTH profiles AND parent_subscriptions on every event)
- ✅ Paywall system fixed — checkAccess() now routes through /api/check-subscription (service role, bypasses RLS) instead of direct anon-key query; trialing status correctly grants access
- ✅ add-child.js Stripe billing update — FIXED (was skipping update during trial; now checks parent_subscriptions as fallback for stripe_subscription_id; handles both active + trialing)
- ✅ Student AI recommendations — dashboard.html shows top 3 weakest topics (< 70% accuracy) as "📚 Recommended Topics to Practice" cards with Practice → buttons; only shown after 3+ sprints
- ✅ Parent AI insights — parent-dashboard.html expandable "📊 AI Insights" panel per child card; shows Needs Practice / Improving / Strong Areas computed from question_results; only shown after 3+ sprints
- ✅ Code cleanup — 41 debug console.log statements removed across 8 files (login.html, dashboard.html, study.html, mock.html, parent-dashboard.html, pricing.html, validate.html, review.html); all console.error/warn kept
- ✅ Hint text removed — "Think carefully about each option" removed from mapDbQuestion() in study.html and mock.html; hint buttons already hidden

---

## CURRENT STATE (28 April 2026)

- **Question bank**: 1,167 validated questions across all topics
- **Test account**: 7 children linked, £75/month subscription (trialing)
- **All core features working**: mock, study, paywall, billing, parent dashboard, AI insights, recommendations
- **Billing**: Per-child pricing — £14.99 first child + £10 each additional (inline Stripe amount, 1499 pence)
- **API endpoints**: create-checkout, stripe-webhook, check-subscription, get-parent-stats, add-child, save-session, mark-written all operational
- **Known limit**: Supabase REST caps question_results at 1,000 rows — sufficient for ~50 sprints per child; not a concern pre-launch

---

## VALIDATOR FEEDBACK SYSTEM (built April 2026)

- validator_feedback table created in Supabase (migration: 20260408000000_add_validator_feedback.sql)
- api/save-feedback.js — routes validator_feedback INSERT server-side (bypasses RLS)
- api/update-verdict.js — routes questions UPDATE server-side (bypasses RLS)
- review.html approve/reject now calls api/update-verdict (not direct Supabase)
- validate.html fetches last 20 labelled feedback rows and injects into Claude prompt as few-shot examples
- manual_review_feedback.sql inserted 57 human-reviewed decisions as training data

---

## LAUNCH PLAN (all items required before go-live)

### NEXT 4 WEEKS — LAUNCH COUNTDOWN

| Week | Priority | Status |
|------|----------|--------|
| Week 1 (now) | Printable SEAG test (Real Life Test — 56-question PDF) | 🔲 Next |
| Week 2 | Tutorial videos integration | 🔲 Upcoming |
| Week 3 | Full testing — end-to-end, mobile, cross-browser | 🔲 Upcoming |
| Week 4 | Launch — switch to Stripe live keys, confirm email | 🔲 Launch |

### Phase 1 — Data Foundation
- [x] 1. Top up thin P7/P6 topics via seed run (see thin topics below)
- [x] 2. Remove Catapult questions (DELETE WHERE source='catapult_test')
- [x] 3. Save study/mock results to Supabase (question_results + progress_summary)
- [x] 4. Stripe end-to-end test — confirm profiles table updates on payment

### Phase 2 — Student Experience
- [x] 5. Personalised recommendations on dashboard (weak topics from history)
- [x] 6. Remove Anthropic/Claude branding from all pages
- [x] 7. Parent section (child progress, weak topics, recent sessions) — parent-dashboard.html + add-child.html + api/add-child.js
- [x] 8. Google OAuth — publish app in Google Cloud Console
- [ ] 9. Results history page
- [x] 10. Function machine question type + SVG diagram
- [x] 11. STAR Chat — SEAG-restricted help chatbot (Anthropic API, strict system prompt limiting to SEAG topics only)
- [x] Parent AI insights — expandable per-child panel (Needs Practice / Improving / Strong Areas)
- [x] Student AI topic recommendations — top 3 weakest topics shown on dashboard after 3+ sprints

### Phase 3 — Pre-Launch
- [ ] 12. **Real Life Test** (printable 56-question paper) — WEEK 1 PRIORITY
- [ ] 13. Full end-to-end user journey test (signup → onboarding → mock → study → payment)
- [ ] 14. Full website QA walkthrough (every page, every button, every user journey tested)
- [x] 15. Privacy Policy review — GDPR compliant, UK Children's Code, ICO registration C1909458
- [x] 16. Terms of Service review — updated for NI law, cooling-off period, children's product
- [x] 17. Cookie policy check — confirm cookie consent banner is working
- [x] 18. Check all footer links work (Privacy, Terms, Support, Facebook)
- [x] 19. Check all email templates in Supabase match STAR branding
- [ ] 20. Mobile testing on real devices (iOS and Android)
- [ ] 21. Cross-browser testing (Chrome, Safari, Firefox, Edge)
- [x] 22. Favicon added
- [x] 23. Check staraitutor.co.uk domain points to the correct site
- [ ] 24. Stripe switch to live keys
- [x] 25. SMTP email configured via Resend.com for staraitutor.co.uk
- [ ] 26. Confirm email enabled in Supabase Auth after SMTP verified
- [x] 27. CLAUDE.md final update

### Phase 4 — Printable Paper System
- [ ] Question paper PDF generator (connected to Supabase) ← IN PROGRESS
- [ ] Answer sheet PDF (matching SEAG format)
- [ ] Parent answer key PDF (with correct answers marked)
- [ ] QR code / reference number on answer key
- [ ] Online marking page (staraitutor.co.uk/mark)
- [ ] Results ingestion — parent submits wrong answers
- [ ] AI recommendations update based on printable results
- [ ] Diagram rendering in question paper

### Phase 5 — Learning Journey
- [ ] Stage detection — AI knows which stage each student is in
- [ ] Progress timeline on parent/student dashboard
- [ ] Stage transition triggers (time-based + performance-based)
- [ ] "Stay sharp" mode for high performers
- [ ] Late joiner detection and accelerated pathway
- [ ] Post-exam feedback collection

### Phase 6 — AI Recommendations Engine
- [ ] Cross-stage performance tracking
- [ ] Topic recovery detection
- [ ] Time pressure effect detection (sprint vs mock performance gap)
- [ ] Burnout prevention ("don't overdo it") messaging
- [ ] Parent-facing plain English summaries of AI recommendations

### Post Launch
- [ ] Results history page (deprioritised — not blocking launch)
- [ ] GCSE expansion (2027)

---

## THIN TOPICS — need top-up before removing Catapult

### P7 (priority — thinner than P6)
| Topic | Current | Target | Need |
|-------|---------|--------|------|
| arithmetic | 25 | 40 | +15 |
| fractions_decimals | 23 | 40 | +17 |
| geometry | 22 | 40 | +18 |
| grammar | 23 | 40 | +17 |
| spelling | 23 | 40 | +17 |

### P6 (borderline)
| Topic | Current | Target | Need |
|-------|---------|--------|------|
| grammar | 25 | 40 | +15 |
| punctuation | 25 | 40 | +15 |
| spelling | 24 | 40 | +16 |
| vocabulary | 21 | 40 | +19 |

---

## KEY DECISIONS (do not reverse without good reason)

1. Pre-seeded question bank — never go back to live generation for mocks
2. Server-side writes via /api/ functions — browser cannot write to Supabase directly
3. Supabase JS 2.39.3 pinned — later versions had silent update failures in browser
4. Comprehension as passage sets — always pull all 13 questions from same passage per mock
5. N option for punctuation/spelling (not E) — matches real SEAG format exactly
6. Validator: FORMAT + DIFFICULTY + TOPIC checks only — does NOT re-derive maths answers
7. AI marking only for written answers — MC is always client-side string match
8. No back button during mock — matches real SEAG exam conditions
9. Diagrams stored as SVG strings in DB at seed time — never generated at runtime during student sessions

---

## COMMON GOTCHAS

- Supabase service role key silently fails from browser (returns 204, writes nothing) — always use /api/ functions
- Supabase JS must stay at 2.39.3
- validate.html and review.html require manual key entry on each visit (no session persistence)
- seed-questions.js reads SUPABASE_SERVICE_ROLE_KEY not SUPABASE_SERVICE_KEY
- Vercel env vars must be set separately from .env — CC reads .env locally, Vercel needs dashboard config
- Anthropic API key has been rotated multiple times — always use latest from console.anthropic.com
- N option: stored as key "N" in options jsonb, displayed as "N. No mistake" — never "E. No mistake"
- Supabase JS v2 client silently caps all SELECT responses at 1,000 rows (adds Range: 0-999 header with no warning). For any query that could return >1,000 rows always use direct REST API fetch with &limit=10000 instead of the supabase-js client .select() call.
- Supabase REST API caps all responses at 1,000 rows regardless of Range headers or auth key level. For any aggregate counts use a Supabase RPC function with SECURITY DEFINER instead — returns just the grouped result, no pagination needed.
- The RPC function get_question_counts() is deployed in Supabase and used by /api/get-question-counts.js — do not drop this function.

---

## QUESTION BUILDER TOOL — Full Plan

### Overview
A separate private internal web app for generating, validating, and 
managing the STAR AI Tutor question bank. Built inside a /question-builder/ 
folder in this repo initially, then moved to its own repo 
(star-question-builder) and deployed as a separate Vercel project on 
the same account.

Connects to the same Supabase instance as the main site.
All existing env vars reused (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 
ANTHROPIC_API_KEY).
Auth: hardcoded password protection (internal tool only).
AI model: claude-haiku-4-5 for all generation and validation (cost control).

### Batch Size Rules (strictly enforced)
- First ever run: 5 questions only — verify manually before continuing
- Second run: 10 questions
- Third run: 25 questions — if pass rate >80% proceed to larger batches
- Full batches: 50 maximum until system is proven stable
- Post-launch weekly top-ups: 20-30 per category per week

### Cost Estimates (Claude Haiku)
- Extract 20 papers: ~£4
- Re-validate 1,156 existing questions: ~£8
- Generate 6,000 new questions inc. rewrites: ~£20
- Ongoing weekly top-ups: ~£2/week
- Total to full bank: ~£35

---

### Phase 1 — Project Setup & Reference Dataset Extraction

Goal: Extract all questions from the 20 Catapult past papers (10 P6, 
10 P7), categorise them, and store as a golden reference dataset in 
Supabase. This is the foundation everything else builds on.

#### Phase 1 Status: ✅ COMPLETE (April 2026)
- ✅ All 20 papers extracted — 10 P6, 10 P7
- ✅ 1,120 reference questions in reference_questions table
- ✅ Each question has: question_text, correct_answer, explanation, category, difficulty, year_group, paper_source, needs_diagram, diagram_description
- ✅ Extraction flow: PDF upload + answer sheet paste → 100% accurate answers with explanations
- ✅ max_tokens increased to 16000 in api/extract-paper.js
- ➡️  Ready for Phase 2: Three-validator system

Files created:
- /question-builder/index.html — password-protected dashboard
- /question-builder/extract.html — PDF upload + answer sheet paste, preview, save
- /api/extract-paper.js — calls Haiku to extract questions (PDF via document API + answer sheet text)
- /api/save-reference.js — inserts to reference_questions table

Supabase table required (run this SQL in Supabase before using):
CREATE TABLE reference_questions (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  question_text text NOT NULL,
  correct_answer text NOT NULL,
  category text NOT NULL,
  difficulty text CHECK (difficulty IN ('easy','medium','hard')),
  year_group text CHECK (year_group IN ('P6','P7')),
  paper_source text,
  extracted_at timestamp DEFAULT now()
);

Dashboard shows:
- Question bank counts by category/year vs target (250 per category)
- Navigation to Extract, Generate, Review Queue pages

Extract page flow:
1. Paste paper content into textarea
2. Select P6/P7 and paper number (1-10)
3. Click Extract — calls /api/extract-paper.js
4. Preview extracted questions in table before saving
5. Click Save to commit to reference_questions table
6. Process one paper at a time — verify first paper before continuing

---

### Phase 2 — Three-Validator System

#### Phase 2 Status: ✅ COMPLETE (April 2026)
- ✅ Three validators built and tested in run-validators.js
- ✅ validate-test.html live for manual testing
- ✅ Validators correctly PASS good questions, REWRITE borderline ones
- ➡️  Ready for Phase 3: Generator with learning loop

Goal: Three independent validators check every question. No manual 
review required for the vast majority of questions.

Validators (three separate /api/ functions):

/api/validate-accuracy.js
- Is the correct answer actually correct?
- Maths: verify by calculation
- English: check grammar/spelling rules
- Returns: { score: 1-10, reason: string, verdict: pass/warn/fail }

/api/validate-difficulty.js  
- Is this appropriate for the target year group (P6/P7, ages 10-11)?
- Compare against reference dataset difficulty distribution
- Check vocabulary level is suitable
- Returns: { score: 1-10, reason: string, verdict: pass/warn/fail }

/api/validate-quality.js
- Is the question clearly worded?
- Is it a near-duplicate of anything already in the bank?
- Are wrong answers plausible but definitely wrong?
- Does it follow SEAG question style?
- Returns: { score: 1-10, reason: string, verdict: pass/warn/fail }

Scoring logic (/api/run-validators.js — orchestrator):
- All three score 7+  → AUTO PASS → insert to questions table (validated=true)
- Any score below 5  → AUTO FAIL → log reason, discard
- Mixed scores       → AUTO REWRITE → return to generator with all 
                       three feedback messages attached
- Max 3 rewrite attempts before AUTO FAIL

Supabase table required:
CREATE TABLE validation_results (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  question_text text,
  category text,
  year_group text,
  v1_score int, v1_reason text,
  v2_score int, v2_reason text,
  v3_score int, v3_reason text,
  outcome text CHECK (outcome IN ('pass','fail','rewrite')),
  attempts int DEFAULT 1,
  created_at timestamp DEFAULT now()
);

---

### Phase 3 — Generator with Learning Loop

#### Phase 3 Status: ✅ COMPLETE (April 2026)
- ✅ System fully working with 80% pass rate
- ✅ 4 test questions saved successfully
- ✅ Ready for bulk generation to build 6,000 question bank
- ➡️  Next session: bulk generate high-priority categories

Goal: Generate original questions using reference dataset as 
style/difficulty guide. Generator improves over time from 
validation feedback.

/api/generate-questions.js
- Accepts: { category, year_group, batch_size }
- Fetches 10-15 examples from reference_questions for that category
- Fetches 20 most recent AUTO FAIL reasons from validation_results
- Fetches 10 highest scoring PASS questions from validation_results
- Builds prompt combining: real examples + fail patterns to avoid + 
  quality targets to aim for
- Returns JSON array of generated questions
- Each question tagged: source='ai_generated_v2', status='pending'

Auto-rewrite loop:
- On REWRITE outcome, generator called again with original question 
  + all three validator feedback messages
- Tracks attempt count — max 3 before AUTO FAIL
- All outcomes logged to validation_results table

---

### Phase 4 — Dashboard & Monitoring

index.html shows:
- Question bank status: Category | P6 count | P7 count | Target | % complete
- Pipeline health (last 7 days): generated / passed / failed / rewrites
- Pass rate trend over time
- Average validator scores by category
- Recent activity feed (last 20 events)
- Estimated cost tracker (tokens used × Haiku pricing)

generate.html:
- Pick category, year group, batch size
- Warning prompt if batch size >50
- Live feed showing pass/rewrite/fail per question as batch runs
- Summary on completion with confirm before writing to live bank

review.html (queue only — should be near empty):
- Only shows questions that hit max rewrites and still failed
- Simple approve / edit / delete interface

---

### Phase 5 — Weekly Top-up Mode (post-launch)

Once initial bank reaches target (250 per category):
- Weekly run: 20-30 questions per category
- Only tops up categories that have dropped below target
- Summary emailed to noreply@staraitutor.co.uk via Resend on completion

---

### Build Order
1. Phase 1 — Reference dataset (foundation for everything else)
2. Phase 2 — Three validators (required before any generation)
3. Phase 3 — Generator + rewrite loop
4. Phase 4 — Dashboard & monitoring UI
5. Phase 5 — Scheduled weekly top-ups (post-launch only)

### Categories to cover (matching existing question bank)
Topics: punctuation, grammar, spelling, vocabulary, comprehension_mc, 
comprehension_written, arithmetic, geometry, fractions_decimals, 
measurement, statistics, algebra_sequences
Year groups: P6 and P7
Total combinations: 24
Target: 250 per combination = 6,000 questions total

### Key decisions
- Never generate more than 50 questions in one batch until system proven
- Nothing enters the live questions table without passing all 3 validators
- Reference dataset is read-only after extraction — never modified
- Generator prompt always includes recent fail reasons to avoid patterns
- All costs logged — alert if single run exceeds £5

---

## Marketing & Launch (May 2026)

### Question Bank Stats
- About **1,167** validated questions (public copy: "1,000+ SEAG-style questions"). Do not claim 10,000+.
- Categories: punctuation, grammar, spelling, vocabulary, comprehension_mc, comprehension_written, arithmetic, geometry, fractions_decimals, measurement, statistics, algebra_sequences

### Core Feature List
- **Mock exams** — full 56-question timed paper matching real SEAG format
- **Topic sprints** — focused practice on a single category (20 questions)
- **Study hall** — untimed practice mode with immediate feedback and explanations
- **Retry wrong answers** — students can replay only the questions they got wrong
- **Parent dashboard** — per-child progress, session history, weak topic breakdown, AI insights panel
- **Google + Stripe login** — OAuth via Google; subscription managed via Stripe
- **AI written-answer marking** — comprehension written questions marked by Claude Haiku
- **AI topic recommendations** — top 3 weakest topics shown on dashboard after 3+ sprints
- **STAR Chat** — SEAG-restricted AI help chatbot (Claude, strict topic guardrails)

### Marketing Lines
- "1,000+ SEAG-style questions" — do not claim 10,000+, a star rating, or reviews until real ones exist
- Do not say "powered by Claude" or mention Anthropic anywhere on student-facing pages

### Outstanding Launch Tasks
- [ ] Switch Stripe to live keys (currently on test keys — NO real payments accepted)
- [ ] Remove all Claude / Anthropic branding from student-facing pages (mock.html, study.html, star-chat.html, dashboard.html)
- [ ] Top up punctuation to 800+ validated questions (currently thin after bulk-fail run)
- [ ] Video feature — TBD (tutorial videos integration planned for Week 2 pre-launch; format/hosting not yet decided)
- [ ] Enable confirm email in Supabase Auth (blocked until SMTP verified end-to-end)
- [ ] Mobile testing on real devices (iOS + Android)
- [ ] Cross-browser testing (Chrome, Safari, Firefox, Edge)

---

## Question Bank Strategy (April 2026)

### Current State
- ~1,170 existing questions tagged source='ai_generated_v3' are live temporarily
- These were generated without full answer options (options field is null or incomplete)
- New questions are generated as source='ai_generated_v2' with full options (A/B/C/D/E or A/B/C/D/N)

### Transition Plan
- Keep ai_generated_v3 questions live until new bank reaches 2,000+ validated questions
- Then bulk-delete ai_generated_v3 questions and replace entirely with ai_generated_v2
- Do not revalidate ai_generated_v3 questions — they will be deleted, not repaired

### Target
- 250 questions per category per year group = 6,000 total
- 12 categories × 2 year groups × 250 = 6,000
- Weekly top-up runs post-launch to maintain 250 per bucket

### Options Format (questions table)
MC questions (all categories except comprehension_written):
  { "A": "option text", "B": "option text", "C": "option text", "D": "option text", "E": "option text" }

Punctuation and spelling MC:
  { "A": "segment text", "B": "segment text", "C": "segment text", "D": "segment text", "N": "No mistake" }

Written questions (comprehension_written):
  null
