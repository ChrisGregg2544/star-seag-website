/* ══════════════════════════════════════════════════════
   Read all dashboard data for a child using service role.
   Bypasses RLS — anon-key reads on sessions/question_results/
   progress_summary are blocked by default RLS policies.

   GET /api/dashboard-data?childId=xxx&weekStart=<ISO>
   Authorization: Bearer <supabase_jwt>
   Returns: { ok, sessionsCount, weekDoneCount, lastScore, lastTotal,
              topicsToReview, questionResults, baselineComplete }
══════════════════════════════════════════════════════ */
import {
  computeProgressSnapshot,
  fetchProgressRow,
  mergeProgressView,
  normalizeQuestionResults,
  parseBadges,
} from '../lib/progress.js';

export const config = { maxDuration: 10 };

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';

function sbGet(path, serviceKey) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      'apikey':        serviceKey,
      'Authorization': `Bearer ${serviceKey}`,
    },
  });
}

function countHeader(res) {
  const cr = res.headers.get('content-range');
  if (!cr) return 0;
  const m = cr.match(/\/(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ ok: false, error: 'Service key not configured' });

  // Verify caller
  const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return res.status(401).json({ ok: false, error: 'Missing Authorization' });

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${jwt}` },
  });
  if (!userRes.ok) return res.status(401).json({ ok: false, error: 'Invalid token' });
  const { id: callerId } = await userRes.json();

  const childId   = req.query?.childId   || callerId;
  const weekStart = req.query?.weekStart || new Date(Date.now() - 7 * 86400000).toISOString();

  // Verify access: caller is the child, or caller is the parent of the child
  let authorized = childId === callerId;
  if (!authorized) {
    let ownerRes = await sbGet(
      `profiles?id=eq.${childId}&parent_id=eq.${callerId}&select=id,archived_at`,
      serviceKey
    );
    if (!ownerRes.ok) {
      ownerRes = await sbGet(
        `profiles?id=eq.${childId}&parent_id=eq.${callerId}&select=id`,
        serviceKey
      );
    }
    const ownerRows = ownerRes.ok ? await ownerRes.json() : [];
    authorized = Array.isArray(ownerRows) && ownerRows.length > 0 && !ownerRows[0].archived_at;
  }
  if (!authorized) return res.status(403).json({ ok: false, error: 'Not authorised' });

  // 1. Total sessions count
  const totalRes = await sbGet(
    `sessions?user_id=eq.${childId}&select=id`,
    serviceKey
  );
  // Need count header — re-fetch with Prefer: count=exact
  const totalCountRes = await fetch(`${SUPABASE_URL}/rest/v1/sessions?user_id=eq.${childId}&select=id`, {
    headers: {
      'apikey':        serviceKey,
      'Authorization': `Bearer ${serviceKey}`,
      'Prefer':        'count=exact',
      'Range':         '0-0',
    },
  });
  const scoredCountRes = await fetch(
    `${SUPABASE_URL}/rest/v1/sessions?user_id=eq.${childId}&score=not.is.null&select=id`,
    {
      headers: {
        'apikey':        serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Prefer':        'count=exact',
        'Range':         '0-0',
      },
    }
  );
  const sessionsCount = countHeader(scoredCountRes.ok ? scoredCountRes : totalCountRes);

  // 2. Sessions this week — fetch rows (for count + actual session types)
  const weekRowsRes = await fetch(
    `${SUPABASE_URL}/rest/v1/sessions?user_id=eq.${childId}&score=not.is.null&completed_at=gte.${weekStart}&select=session_type,completed_at&order=completed_at.asc&limit=50`,
    {
      headers: {
        'apikey':        serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
      },
    }
  );
  const weekRows    = weekRowsRes.ok ? await weekRowsRes.json() : [];
  const weekDoneCount = Array.isArray(weekRows) ? weekRows.length : 0;
  const weekSessions  = Array.isArray(weekRows) ? weekRows.map(r => r.session_type) : [];

  // 2b. Real Life Test count this week (session_type in the schema is 'real_life_test')
  const guardianCountRes = await fetch(
    `${SUPABASE_URL}/rest/v1/guardian_papers?child_id=eq.${childId}&generated_at=gte.${weekStart}&select=id`,
    {
      headers: {
        'apikey':        serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Prefer':        'count=exact',
        'Range':         '0-0',
      },
    }
  );
  const guardianTestCount = countHeader(guardianCountRes);

  // 3. Progress summary (last score + topics to review + Phase 2 persisted fields)
  function sbFetch(path, method, body, key) {
    return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'apikey': key,
        'Authorization': `Bearer ${key}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }
  const { row: ps } = await fetchProgressRow(sbFetch, childId, serviceKey);

  // 4. Question results (for skills map) — cap at 1000 rows (sufficient for skill map)
  const qrRes  = await sbGet(
    `question_results?user_id=eq.${childId}&select=topic,correct&limit=1000`,
    serviceKey
  );
  const qrRaw = qrRes.ok ? await qrRes.json() : [];
  const qrData = normalizeQuestionResults(Array.isArray(qrRaw) ? qrRaw : []);

  // 5. baseline_complete + year_group from profile
  const profRes = await sbGet(
    `profiles?id=eq.${childId}&select=baseline_complete,year_group&limit=1`,
    serviceKey
  );
  const [prof] = profRes.ok ? await profRes.json() : [null];

  // 6. Recent completed sessions — used by the kid app to derive streak, stars,
  //    stage progress, and the weekly strip. Existing fields above are unchanged.
  async function fetchRecentSessions(select) {
    const recentRes = await fetch(
      `${SUPABASE_URL}/rest/v1/sessions?user_id=eq.${childId}&select=${select}&order=completed_at.desc&limit=200`,
      {
        headers: {
          'apikey':        serviceKey,
          'Authorization': `Bearer ${serviceKey}`,
        },
      }
    );
    if (!recentRes.ok) return null;
    const rows = await recentRes.json();
    return Array.isArray(rows) ? rows : [];
  }
  let recentSessions = await fetchRecentSessions('session_type,completed_at,score,total_questions,topic');
  if (recentSessions === null) {
    recentSessions = await fetchRecentSessions('session_type,completed_at,score,total_questions') || [];
  }
  recentSessions = recentSessions.filter(r => r && r.completed_at && r.score != null);

  const computed = computeProgressSnapshot({
    yearGroup: prof?.year_group || 'P6',
    sessions: recentSessions,
    questionResults: Array.isArray(qrData) ? qrData : [],
    previous: ps,
  });
  const merged = mergeProgressView({
    persisted: ps,
    computed,
    sessionsCount: sessionsCount || recentSessions.length,
  });

  return res.status(200).json({
    ok:               true,
    sessionsCount,
    weekDoneCount,
    weekSessions,
    guardianTestCount,
    lastScore:        ps?.last_score    ?? null,
    lastTotal:        ps?.last_total    ?? null,
    topicsToReview:   ps?.topics_to_review ?? [],
    questionResults:  Array.isArray(qrData) ? qrData : [],
    baselineComplete: prof?.baseline_complete === true,
    recentSessions,
    stars:            merged.stars,
    currentStreak:    merged.current_streak,
    longestStreak:    merged.longest_streak,
    currentStage:     merged.current_stage,
    badges:           merged.badges.length ? merged.badges : parseBadges(ps?.badges),
    progressPersisted: merged.progressPersisted,
  });
}
