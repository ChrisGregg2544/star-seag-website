/* Shared Phase 2 progress math.
   Star values MUST stay in lock-step with dashboard.html starsForSession():
     100% → 3, ≥80% → 2, otherwise 1 (and 1 if total_questions is missing).
   Stage 1–4 follows the kid path thresholds (3 / 8 / 16 sessions) and can
   also advance from completed Sprints + passed Checkpoints. Stage never
   regresses once stored. */

export const P6_STAGES = ['Warm-Up', 'Skill Builder', 'Step-Up', 'P7 Ready'];
export const P7_STAGES = ['Foundations Check', 'Topic Mastery', 'Speed & Accuracy', 'Exam Ready'];

export const BADGE_META = {
  first_sprint:  { ico: '🌱', nm: 'First Sprint',     ds: 'Finish one session' },
  streak_3:      { ico: '🔥', nm: '3-day streak',     ds: 'Practise 3 days running' },
  streak_7:      { ico: '🏅', nm: 'Week of STAR',     ds: 'Practise 7 days running' },
  stage_1_clear: { ico: '①', nm: 'Stage 1 clear',    ds: 'Finish Stage 1' },
  stage_2_clear: { ico: '②', nm: 'Stage 2 clear',    ds: 'Finish Stage 2' },
  stage_3_clear: { ico: '③', nm: 'Stage 3 clear',    ds: 'Finish Stage 3' },
  stage_4_clear: { ico: '🏆', nm: 'Exam Ready',       ds: 'Reach Stage 4' },
  accuracy_90:   { ico: '🎯', nm: '90% accuracy',     ds: 'Score 90% or more in a session' },
};

export const CHECKPOINT_TYPES = new Set(['mini_sprint', 'full_mock', 'real_life_test']);
export const CHECKPOINT_PASS_PCT = 0.70;

export function stageNames(yearGroup) {
  return yearGroup === 'P7' ? P7_STAGES : P6_STAGES;
}

export function dayKey(d) {
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
}

export function isCheckpoint(session) {
  return CHECKPOINT_TYPES.has(session?.session_type);
}

export function sessionPct(session) {
  const total = Number(session?.total_questions) || 0;
  const score = Number(session?.score) || 0;
  if (total <= 0) return 0;
  return score / total;
}

export function passedCheckpoint(session) {
  return isCheckpoint(session) && sessionPct(session) >= CHECKPOINT_PASS_PCT;
}

/** Matches dashboard.html starsForSession — keep these numbers identical. */
export function starsForSession(session) {
  const total = Number(session?.total_questions) || 0;
  const score = Number(session?.score) || 0;
  if (total <= 0) return 1;
  const pct = score / total;
  if (pct >= 1) return 3;
  if (pct >= 0.8) return 2;
  return 1;
}

export function computeStars(sessions) {
  return (sessions || []).reduce((n, s) => n + starsForSession(s), 0);
}

export function sessionDays(sessions) {
  const set = new Set();
  (sessions || []).forEach((s) => {
    if (s?.completed_at) {
      const key = dayKey(s.completed_at);
      if (key) set.add(key);
    }
  });
  return set;
}

export function computeStreak(sessions, now = new Date()) {
  const days = sessionDays(sessions);
  if (days.size === 0) return 0;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let cursor = new Date(today);
  if (!days.has(dayKey(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
    if (!days.has(dayKey(cursor))) return 0;
  }
  let streak = 0;
  while (days.has(dayKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export function computeLongestStreak(sessions) {
  const keys = [...sessionDays(sessions)].sort();
  if (!keys.length) return 0;
  let best = 1;
  let run = 1;
  for (let i = 1; i < keys.length; i++) {
    const prev = new Date(keys[i - 1] + 'T00:00:00');
    const cur = new Date(keys[i] + 'T00:00:00');
    const diff = Math.round((cur - prev) / 86400000);
    if (diff === 1) {
      run++;
      if (run > best) best = run;
    } else if (diff > 1) {
      run = 1;
    }
  }
  return best;
}

export function overallAccuracy(questionResults) {
  const rows = Array.isArray(questionResults) ? questionResults : [];
  if (!rows.length) return 0;
  return Math.round(rows.filter((r) => r.correct).length / rows.length * 100);
}

export function computeStage({ yearGroup, sessions, questionResults, previousStage } = {}) {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.completed_at) : [];
  const n = list.length;
  const sprints = list.filter((s) => !isCheckpoint(s)).length;
  const passed = list.filter(passedCheckpoint).length;
  const accuracy = overallAccuracy(questionResults);
  const accNeed = yearGroup === 'P7' ? 75 : 70;

  let stage = 1;
  // Path UI currently advances at 3 / 8 / 16 sessions. Checkpoint clears can
  // also move a child on once they have done the stage's Sprint work.
  if (n >= 3 || (sprints >= 4 && passed >= 1)) stage = 2;
  if (n >= 8 || (sprints >= 8 && passed >= 2)) stage = 3;
  if ((n >= 16 || (sprints >= 12 && passed >= 3)) && accuracy >= accNeed) stage = 4;

  const prev = Number(previousStage);
  if (Number.isFinite(prev) && prev >= 1) stage = Math.max(stage, Math.min(4, Math.round(prev)));
  return Math.min(4, Math.max(1, stage));
}

export function sprintsUntilCheckpoint(stage, sessionsCount) {
  const n = Number(sessionsCount) || 0;
  const stageStart = stage === 1 ? 0 : stage === 2 ? 3 : stage === 3 ? 8 : 16;
  const inStage = Math.max(0, n - stageStart);
  if (inStage >= 4) return 0; // checkpoint is next (or already due)
  return 4 - inStage;
}

export function computeBadges({ sessions, streak, longestStreak, stage, previousBadges } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const earned = new Set(Array.isArray(previousBadges) ? previousBadges.filter(Boolean) : []);
  if (list.length >= 1) earned.add('first_sprint');
  const bestStreak = Math.max(Number(streak) || 0, Number(longestStreak) || 0);
  if (bestStreak >= 3) earned.add('streak_3');
  if (bestStreak >= 7) earned.add('streak_7');
  const st = Number(stage) || 1;
  const n = list.length;
  // Stage N clear is earned when Stage N is finished. Session thresholds match
  // computeStage (3 / 8 / 16). Stage 4 still needs the accuracy gate, so a child
  // who has finished Stage 3 work but is not yet Exam Ready still earns Stage 3 clear.
  if (st >= 2 || n >= 3) earned.add('stage_1_clear');
  if (st >= 3 || n >= 8) earned.add('stage_2_clear');
  if (st >= 4 || n >= 16) earned.add('stage_3_clear');
  if (st >= 4) earned.add('stage_4_clear');
  if (list.some((s) => sessionPct(s) >= 0.9 && (Number(s.total_questions) || 0) > 0)) {
    earned.add('accuracy_90');
  }
  return [...earned];
}

export function parseBadges(value) {
  if (Array.isArray(value)) return value.filter((b) => typeof b === 'string');
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((b) => typeof b === 'string') : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

export function progressLooksBackfilled(ps, sessionsCount) {
  if (!ps) return false;
  const stars = Number(ps.stars);
  const badges = parseBadges(ps.badges);
  const stage = Number(ps.current_stage);
  if (!Number.isFinite(stars) && !Number.isFinite(stage) && badges.length === 0) return false;
  // Defaults after ADD COLUMN: stars=0, stage=1, badges=[]. Treat that as
  // "not backfilled yet" when the child already has completed sessions.
  if ((sessionsCount || 0) > 0 && (!Number.isFinite(stars) || stars <= 0) && badges.length === 0) {
    return false;
  }
  return Number.isFinite(stars) || Number.isFinite(stage) || badges.length > 0;
}

export function mergeProgressView({ persisted, computed, sessionsCount }) {
  const backfilled = progressLooksBackfilled(persisted, sessionsCount);
  const stars = backfilled && Number.isFinite(Number(persisted?.stars))
    ? Math.max(Number(persisted.stars) || 0, computed.stars || 0)
    : (computed.stars || 0);
  const currentStreak = computed.current_streak || 0;
  const longest = Math.max(
    Number(persisted?.longest_streak) || 0,
    computed.longest_streak || 0,
    currentStreak
  );
  const stage = Math.max(
    Number(persisted?.current_stage) || 1,
    computed.current_stage || 1
  );
  const badges = [...new Set([
    ...parseBadges(persisted?.badges),
    ...(computed.badges || []),
  ])];
  return {
    stars,
    current_streak: currentStreak,
    longest_streak: longest,
    current_stage: Math.min(4, Math.max(1, stage)),
    badges,
    progressPersisted: backfilled,
  };
}

export function computeProgressSnapshot({ yearGroup, sessions, questionResults, previous } = {}) {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.completed_at) : [];
  const current_streak = computeStreak(list);
  const longest_streak = Math.max(
    computeLongestStreak(list),
    Number(previous?.longest_streak) || 0,
    current_streak
  );
  const current_stage = computeStage({
    yearGroup,
    sessions: list,
    questionResults,
    previousStage: previous?.current_stage,
  });
  const stars = computeStars(list);
  const badges = computeBadges({
    sessions: list,
    streak: current_streak,
    longestStreak: longest_streak,
    stage: current_stage,
    previousBadges: parseBadges(previous?.badges),
  });
  return {
    stars,
    current_streak,
    longest_streak,
    current_stage,
    badges,
    sessions_completed: list.length,
  };
}

function missingColumnError(text) {
  return /column|schema cache|could not find/i.test(String(text || ''));
}

async function readJson(res) {
  try { return await res.json(); } catch (_) { return null; }
}

export async function fetchProgressRow(sbFetch, childId, serviceKey) {
  const full = await sbFetch(
    `progress_summary?user_id=eq.${childId}&select=user_id,sessions_completed,current_streak,longest_streak,stars,current_stage,badges,last_score,last_total,topics_to_review,last_session_at,strongest_topic,weakest_topic&limit=1`,
    'GET', undefined, serviceKey
  );
  if (full.ok) {
    const rows = await readJson(full);
    return { row: Array.isArray(rows) ? rows[0] || null : null, columnsReady: true };
  }
  const text = await full.text();
  if (!missingColumnError(text)) {
    console.warn('[progress] progress_summary read failed:', text.slice(0, 180));
  }
  const basic = await sbFetch(
    `progress_summary?user_id=eq.${childId}&select=user_id,sessions_completed,current_streak,last_score,last_total,topics_to_review,last_session_at,strongest_topic,weakest_topic&limit=1`,
    'GET', undefined, serviceKey
  );
  const rows = basic.ok ? await readJson(basic) : [];
  return { row: Array.isArray(rows) ? rows[0] || null : null, columnsReady: false };
}

export async function fetchChildSessions(sbFetch, childId, serviceKey) {
  const res = await sbFetch(
    `sessions?user_id=eq.${childId}&select=id,session_type,score,total_questions,completed_at,topic,track&order=completed_at.asc&limit=10000`,
    'GET', undefined, serviceKey
  );
  if (!res.ok) {
    const retry = await sbFetch(
      `sessions?user_id=eq.${childId}&select=id,session_type,score,total_questions,completed_at&order=completed_at.asc&limit=10000`,
      'GET', undefined, serviceKey
    );
    const rows = retry.ok ? await readJson(retry) : [];
    return Array.isArray(rows) ? rows.filter((r) => r && r.completed_at && !(r.session_type === 'real_life_test' && r.score == null)) : [];
  }
  const rows = await readJson(res);
  return Array.isArray(rows) ? rows.filter((r) => r && r.completed_at && !(r.session_type === 'real_life_test' && r.score == null)) : [];
}

export async function fetchChildQuestionResults(sbFetch, childId, serviceKey) {
  const res = await sbFetch(
    `question_results?user_id=eq.${childId}&select=topic,correct&limit=10000`,
    'GET', undefined, serviceKey
  );
  const rows = res.ok ? await readJson(res) : [];
  return Array.isArray(rows) ? rows : [];
}

export async function fetchChildYearGroup(sbFetch, childId, serviceKey) {
  const res = await sbFetch(
    `profiles?id=eq.${childId}&select=year_group,parent_id&limit=1`,
    'GET', undefined, serviceKey
  );
  const rows = res.ok ? await readJson(res) : [];
  return Array.isArray(rows) && rows[0] ? rows[0] : { year_group: 'P6', parent_id: null };
}

export async function persistProgressSummary(sbFetch, serviceKey, row) {
  const full = {
    user_id: row.user_id,
    last_score: row.last_score,
    last_total: row.last_total,
    topics_to_review: row.topics_to_review || [],
    last_session_at: row.last_session_at,
    updated_at: row.updated_at,
    sessions_completed: row.sessions_completed,
    current_streak: row.current_streak,
    longest_streak: row.longest_streak,
    stars: row.stars,
    current_stage: row.current_stage,
    badges: row.badges || [],
  };
  if (row.strongest_topic) full.strongest_topic = row.strongest_topic;
  if (row.weakest_topic) full.weakest_topic = row.weakest_topic;

  let res = await sbFetch('progress_summary', 'POST', full, serviceKey, {
    Prefer: 'resolution=merge-duplicates,return=minimal',
  });
  if (res.ok) return { ok: true, columnsReady: true };

  const text = await res.text();
  if (!missingColumnError(text)) {
    console.error('[progress] progress_summary upsert error:', text.slice(0, 200));
    return { ok: false, columnsReady: true };
  }

  console.warn('[progress] Phase 2 columns missing — retrying progress_summary upsert without them. Run migrations/20261228_phase2_progress_and_emails.sql');
  const fallback = {
    user_id: row.user_id,
    last_score: row.last_score,
    last_total: row.last_total,
    topics_to_review: row.topics_to_review || [],
    last_session_at: row.last_session_at,
    updated_at: row.updated_at,
    sessions_completed: row.sessions_completed,
    current_streak: row.current_streak,
  };
  res = await sbFetch('progress_summary', 'POST', fallback, serviceKey, {
    Prefer: 'resolution=merge-duplicates,return=minimal',
  });
  if (!res.ok) {
    const t2 = await res.text();
    // sessions_completed / current_streak already exist, but if even that fails,
    // write the original Phase 1 payload so saving a session never breaks.
    console.warn('[progress] fallback upsert failed, writing legacy fields:', t2.slice(0, 160));
    const legacy = await sbFetch('progress_summary', 'POST', {
      user_id: row.user_id,
      last_score: row.last_score,
      last_total: row.last_total,
      topics_to_review: row.topics_to_review || [],
      last_session_at: row.last_session_at,
      updated_at: row.updated_at,
    }, serviceKey, { Prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!legacy.ok) {
      console.error('[progress] legacy progress_summary upsert error:', (await legacy.text()).slice(0, 200));
      return { ok: false, columnsReady: false };
    }
  }
  return { ok: true, columnsReady: false };
}

export async function resetQuietWeeks(sbFetch, serviceKey, parentId) {
  if (!parentId) return;
  const res = await sbFetch(
    `parent_subscriptions?parent_id=eq.${parentId}`,
    'PATCH',
    { quiet_weeks_nudged: 0, updated_at: new Date().toISOString() },
    serviceKey,
    { Prefer: 'return=minimal' }
  );
  if (!res.ok) {
    const text = await res.text();
    if (missingColumnError(text)) {
      console.warn('[progress] quiet_weeks_nudged column missing — skip reset until migration runs');
    } else {
      console.warn('[progress] quiet_weeks_nudged reset failed (non-fatal):', text.slice(0, 160));
    }
  }
}

/** Canonical topic slug used by the questions table and dashboard. */
export const TOPIC_SLUGS = [
  'punctuation', 'grammar', 'spelling', 'vocabulary', 'comprehension',
  'arithmetic', 'geometry', 'fractions_decimals', 'measurement',
  'statistics', 'algebra_sequences',
];

const TOPIC_ALIASES = {
  punctuation: 'punctuation',
  grammar: 'grammar',
  spelling: 'spelling',
  vocabulary: 'vocabulary',
  comprehension: 'comprehension',
  comprehension_mc: 'comprehension',
  comprehension_written: 'comprehension',
  'comprehension (written)': 'comprehension',
  arithmetic: 'arithmetic',
  geometry: 'geometry',
  fractions_decimals: 'fractions_decimals',
  'fractions & decimals': 'fractions_decimals',
  'fractions and decimals': 'fractions_decimals',
  fractions: 'fractions_decimals',
  measurement: 'measurement',
  statistics: 'statistics',
  algebra_sequences: 'algebra_sequences',
  'algebra & sequences': 'algebra_sequences',
  'algebra and sequences': 'algebra_sequences',
  algebra: 'algebra_sequences',
};

/**
 * Study/mock historically saved display labels ("Comprehension") rather than
 * DB slugs ("comprehension_mc"). Dashboard topic cards look up slugs, so
 * un-normalised rows made every topic look "Not started".
 */
export function canonicalTopic(topic) {
  if (topic == null) return '';
  const raw = String(topic).trim();
  if (!raw) return '';
  const key = raw.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const underscored = raw.toLowerCase().replace(/[\s-]+/g, '_');
  return TOPIC_ALIASES[raw.toLowerCase()]
    || TOPIC_ALIASES[underscored]
    || TOPIC_ALIASES[key]
    || underscored;
}

export function normalizeQuestionResults(questionResults) {
  return (Array.isArray(questionResults) ? questionResults : []).map((r) => ({
    ...r,
    topic: canonicalTopic(r?.topic) || r?.topic || null,
  }));
}

export function topicAccuracyMaps(questionResults) {
  const map = {};
  (questionResults || []).forEach((r) => {
    const t = canonicalTopic(r.topic);
    if (!t) return;
    if (!map[t]) map[t] = { correct: 0, total: 0 };
    map[t].total++;
    if (r.correct) map[t].correct++;
  });
  return map;
}

export function strongestAndWeakest(questionResults) {
  const map = topicAccuracyMaps(questionResults);
  const ranked = Object.entries(map)
    .filter(([, s]) => s.total >= 3)
    .map(([topic, s]) => ({ topic, pct: s.correct / s.total }))
    .sort((a, b) => b.pct - a.pct);
  return {
    strongest_topic: ranked[0]?.topic || null,
    weakest_topic: ranked.length ? ranked[ranked.length - 1].topic : null,
  };
}

/**
 * Recompute stars/streaks/badges/stage from session history and persist.
 * Never throws to the caller — session saving must still succeed.
 */
export async function recomputeAndPersistProgress({
  sbFetch,
  serviceKey,
  childId,
  parentId,
  lastScore,
  lastTotal,
  topicsToReview,
}) {
  try {
    const [{ row: previous }, sessions, questionResults, profile] = await Promise.all([
      fetchProgressRow(sbFetch, childId, serviceKey),
      fetchChildSessions(sbFetch, childId, serviceKey),
      fetchChildQuestionResults(sbFetch, childId, serviceKey),
      fetchChildYearGroup(sbFetch, childId, serviceKey),
    ]);

    const snapshot = computeProgressSnapshot({
      yearGroup: profile.year_group || 'P6',
      sessions,
      questionResults,
      previous,
    });
    const topics = strongestAndWeakest(questionResults);
    const prevBadges = parseBadges(previous?.badges);
    const newBadges = snapshot.badges.filter((b) => !prevBadges.includes(b));
    const previousStage = Number(previous?.current_stage) || 1;
    const now = new Date().toISOString();

    await persistProgressSummary(sbFetch, serviceKey, {
      user_id: childId,
      last_score: lastScore,
      last_total: lastTotal,
      topics_to_review: topicsToReview || previous?.topics_to_review || [],
      last_session_at: now,
      updated_at: now,
      sessions_completed: snapshot.sessions_completed,
      current_streak: snapshot.current_streak,
      longest_streak: snapshot.longest_streak,
      stars: snapshot.stars,
      current_stage: snapshot.current_stage,
      badges: snapshot.badges,
      strongest_topic: topics.strongest_topic,
      weakest_topic: topics.weakest_topic,
    });

    const ownerId = profile.parent_id || parentId;
    await resetQuietWeeks(sbFetch, serviceKey, ownerId);

    const lastSession = sessions[sessions.length - 1];
    return {
      stars: snapshot.stars,
      starsEarned: lastSession ? starsForSession(lastSession) : 0,
      current_streak: snapshot.current_streak,
      longest_streak: snapshot.longest_streak,
      current_stage: snapshot.current_stage,
      previous_stage: previousStage,
      stageUp: snapshot.current_stage > previousStage,
      badges: snapshot.badges,
      newBadges,
      stageName: stageNames(profile.year_group || 'P6')[snapshot.current_stage - 1],
    };
  } catch (err) {
    console.error('[progress] recompute failed (non-fatal):', err && err.message);
    return null;
  }
}
