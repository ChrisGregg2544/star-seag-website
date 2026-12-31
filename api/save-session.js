/* ══════════════════════════════════════════════════════
   Save a completed mini-mock session server-side.
   Uses service role key to bypass RLS.
   Verifies the requesting parent owns the child before writing.

   Accepts POST with Authorization: Bearer <supabase_jwt>
   Body: { childId, session, questionResults, missedTopics, freeSprintsUsed }
   Returns: { ok: true, sessionId } or { ok: false, error: string }
══════════════════════════════════════════════════════ */
import { recomputeAndPersistProgress, resetQuietWeeks, fetchChildYearGroup, canonicalTopic } from '../lib/progress.js';
import {
  FREE_SPRINT_ALLOWANCE,
  PRINTABLE_PAPERS_PER_WEEK,
  hasPaidAccess,
  subjectForPaperQuestion,
} from '../lib/billing.js';
import { fetchParentSubscription } from '../lib/family.js';

export const config = { maxDuration: 20 };

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';

function sbFetch(path, method, body, serviceKey, extraHeaders = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'apikey': serviceKey,
      'Authorization': `Bearer ${serviceKey}`,
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// ══════════════════════════════════════════════════════════════
// PAPER CODE HELPERS
// ══════════════════════════════════════════════════════════════
const PAPER_CODE_CHARS = 'ABCDEFGHJKMNPRSTUVWXYZ23456789'; // 30 chars — excludes O/I/L/Q/0/1

function generatePaperCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += PAPER_CODE_CHARS[Math.floor(Math.random() * 30)];
  return code;
}

async function getUniquePaperCode(serviceKey) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generatePaperCode();
    const res = await sbFetch(`guardian_papers?paper_code=eq.${code}&select=id`, 'GET', undefined, serviceKey);
    const rows = res.ok ? await res.json() : [{}];
    if (Array.isArray(rows) && rows.length === 0) return code;
  }
  throw new Error('Could not generate unique paper code');
}

// ══════════════════════════════════════════════════════════════
// ACTION: save-paper  (requires JWT — parent must be logged in)
// POST { action:'save-paper', childId, childName, yearGroup,
//        scoredQuestions[56], historyQuestionIds[66] }
// Returns { ok, paper_code, session_id }
// ══════════════════════════════════════════════════════════════
async function handleSavePaper(req, res, serviceKey, parentId) {
  const { childId, childName, yearGroup, scoredQuestions, historyQuestionIds } = req.body;

  if (!childId)   return res.status(400).json({ ok: false, error: 'childId required' });
  if (!childName) return res.status(400).json({ ok: false, error: 'childName required' });
  if (!yearGroup) return res.status(400).json({ ok: false, error: 'yearGroup required' });
  if (!Array.isArray(scoredQuestions) || scoredQuestions.length !== 56)
    return res.status(400).json({ ok: false, error: 'scoredQuestions must be an array of 56' });

  // Verify access: direct student or parent owns this child
  let authorized = childId === parentId;
  if (!authorized) {
    const ownerRes = await sbFetch(`profiles?id=eq.${childId}&parent_id=eq.${parentId}&select=id`, 'GET', undefined, serviceKey);
    const ownerRows = ownerRes.ok ? await ownerRes.json() : [];
    authorized = Array.isArray(ownerRows) && ownerRows.length > 0;
  }
  if (!authorized) return res.status(403).json({ ok: false, error: 'Not authorised for this child' });

  let parentSub;
  try {
    parentSub = await fetchParentSubscription(sbFetch, serviceKey, parentId);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Could not check subscription' });
  }
  if (!hasPaidAccess(parentSub)) {
    return res.status(402).json({ ok: false, error: 'Printable papers need an active subscription or trial.' });
  }

  const weekStart = new Date();
  const day = weekStart.getDay();
  weekStart.setDate(weekStart.getDate() - (day === 0 ? 6 : day - 1));
  weekStart.setHours(0, 0, 0, 0);
  const papersRes = await sbFetch(
    `guardian_papers?child_id=eq.${childId}&generated_at=gte.${weekStart.toISOString()}&select=id`,
    'GET', undefined, serviceKey
  );
  const paperRows = papersRes.ok ? await papersRes.json() : [];
  if (Array.isArray(paperRows) && paperRows.length >= PRINTABLE_PAPERS_PER_WEEK) {
    return res.status(429).json({ ok: false, error: 'This child has already printed 3 papers this week.' });
  }

  // 0. Look up correct answers server-side (the client no longer sends them).
  //    Never allowed to break paper saving — on any failure, degrade to no map.
  const lookupIds = [...new Set(
    (Array.isArray(historyQuestionIds) && historyQuestionIds.length
      ? historyQuestionIds
      : scoredQuestions.map(q => q.id)).filter(Boolean)
  )];
  const answers = {}; // id -> { answer, explanation }
  try {
    // Chunk the id list so the request URL never gets too long for the pooler.
    for (let i = 0; i < lookupIds.length; i += 40) {
      const chunk = lookupIds.slice(i, i + 40);
      const aRes = await sbFetch(
        `questions?id=in.(${chunk.join(',')})&select=id,correct_answer,explanation`,
        'GET', undefined, serviceKey
      );
      if (!aRes.ok) { console.warn('[save-paper] answer lookup chunk failed:', aRes.status, (await aRes.text()).slice(0, 120)); continue; }
      const rows = await aRes.json();
      for (const row of rows) answers[row.id] = { answer: row.correct_answer, explanation: row.explanation };
    }
  } catch (e) {
    console.warn('[save-paper] answer lookup threw (continuing without answers):', e.message);
  }
  // Enrich the stored scoredQuestions with the looked-up answer
  const enrichedScored = scoredQuestions.map(q => ({ ...q, answer: answers[q.id]?.answer ?? null }));

  // Printing a paper must not create a completed session. The session row is
  // written only when a parent submits results.
  const sessionId = null;

  // 2. INSERT student_question_history (all 66 questions for dedup on future papers)
  const histIds = Array.isArray(historyQuestionIds) && historyQuestionIds.length
    ? historyQuestionIds : scoredQuestions.map(q => q.id);
  const seenAt = new Date().toISOString();
  const histRes = await sbFetch('student_question_history', 'POST',
    histIds.map(qid => ({ student_id: childId, user_id: childId, question_id: qid, seen_at: seenAt })),
    serviceKey, { 'Prefer': 'return=minimal' });
  if (!histRes.ok) console.warn('[save-paper] history insert warn:', (await histRes.text()).slice(0, 200));

  // 3. Generate unique paper code + INSERT guardian_papers
  let paper_code;
  try { paper_code = await getUniquePaperCode(serviceKey); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }

  const paperInsertRes = await sbFetch('guardian_papers', 'POST', {
    paper_code, child_id: childId, parent_id: parentId,
    child_name: childName, year_group: yearGroup,
    session_id: sessionId, questions: enrichedScored,
  }, serviceKey, { 'Prefer': 'return=minimal' });

  if (!paperInsertRes.ok) {
    const t = await paperInsertRes.text();
    console.error('[save-paper] guardian_papers insert error:', t.slice(0, 200));
    return res.status(500).json({ ok: false, error: 'Failed to save paper record' });
  }

  console.log(`[save-paper] ✅ paper ${paper_code} saved for child ${childId}`);
  return res.status(200).json({ ok: true, paper_code, session_id: sessionId, answers });
}

// ══════════════════════════════════════════════════════════════
// ACTION: get-paper  (no auth — paper_code is sufficient)
// GET  /api/save-session?action=get-paper&code=XK7R2P
// POST { action:'get-paper', code:'XK7R2P' }
// Returns paper metadata + question list (WITHOUT correct answers)
// ══════════════════════════════════════════════════════════════
async function handleGetPaper(req, res, serviceKey) {
  const raw  = req.method === 'GET' ? (req.query?.code || '') : (req.body?.code || '');
  const code = raw.toString().trim().toUpperCase();

  if (!code || !/^[A-Z2-9]{6}$/.test(code))
    return res.status(400).json({ ok: false, error: 'Invalid paper code' });

  const paperRes = await sbFetch(
    `guardian_papers?paper_code=eq.${code}&select=paper_code,child_name,year_group,generated_at,results_entered_at,questions`,
    'GET', undefined, serviceKey
  );
  if (!paperRes.ok) return res.status(500).json({ ok: false, error: 'Database error' });
  const rows = await paperRes.json();
  if (!Array.isArray(rows) || !rows.length)
    return res.status(404).json({ ok: false, error: 'Paper not found' });

  const p = rows[0];
  return res.status(200).json({
    ok:               true,
    paper_code:       p.paper_code,
    child_name:       p.child_name,
    year_group:       p.year_group,
    generated_at:     p.generated_at,
    already_submitted: !!p.results_entered_at,
    // Return topic + type per question so UI renders right option buttons — no correct answers
    questions: (p.questions || []).map(q => ({ n: q.n, topic: q.topic, type: q.type })),
  });
}

// ══════════════════════════════════════════════════════════════
// ACTION: submit-results  (no auth — paper_code is sufficient)
// POST { action:'submit-results', code:'XK7R2P',
//        answers:[{ n:1, answer:'C' }, ...] }
// Returns { ok, score, total, english_score, maths_score,
//           topics_to_review, results[] }
// ══════════════════════════════════════════════════════════════
async function handleSubmitResults(req, res, serviceKey) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST required' });

  const { code, answers } = req.body || {};
  if (!code || typeof code !== 'string') return res.status(400).json({ ok: false, error: 'code required' });
  if (!Array.isArray(answers))           return res.status(400).json({ ok: false, error: 'answers array required' });

  const cleanCode = code.trim().toUpperCase();

  // Fetch full paper row including correct answers (server-side only — never sent to browser)
  const paperRes = await sbFetch(
    `guardian_papers?paper_code=eq.${cleanCode}&select=child_id,session_id,questions`,
    'GET', undefined, serviceKey
  );
  if (!paperRes.ok) return res.status(500).json({ ok: false, error: 'Database error' });
  const rows = await paperRes.json();
  if (!Array.isArray(rows) || !rows.length)
    return res.status(404).json({ ok: false, error: 'Paper not found' });

  const { child_id, questions: paperQs } = rows[0];
  let session_id = rows[0].session_id;

  // Build answer lookup: question_number → submitted answer
  const answerMap = {};
  for (const a of answers) { if (a.n != null) answerMap[Number(a.n)] = (a.answer || '').trim().toUpperCase(); }

  // Mark each of the 56 scored questions
  let score = 0, englishScore = 0, mathsScore = 0;
  const topicCorrect = {}, topicTotal = {};
  const qrRows = [], resultDetails = [];

  for (const q of paperQs) {
    const submitted = answerMap[q.n] ?? null;
    const correct   = submitted !== null &&
      (q.type === 'written' ? submitted === 'CORRECT' : submitted === q.answer);
    const isEnglish = q.n <= 28;

    if (correct) { score++; if (isEnglish) englishScore++; else mathsScore++; }

    topicTotal[q.topic]   = (topicTotal[q.topic]   || 0) + 1;
    topicCorrect[q.topic] = (topicCorrect[q.topic] || 0) + (correct ? 1 : 0);

    qrRows.push({ session_id, user_id: child_id, question_id: q.id,
      topic: canonicalTopic(q.topic) || q.topic, question_type: subjectForPaperQuestion(q), correct });
    resultDetails.push({ n: q.n, correct, submitted, expected: q.answer });
  }

  const topicsToReview = Object.keys(topicTotal).filter(t =>
    (topicCorrect[t] || 0) / topicTotal[t] < 0.70
  );

  // Create the session now that results exist. Older papers may already have a
  // placeholder session from print time — reuse that row when present.
  if (!session_id) {
    const profileRes = await sbFetch(`profiles?id=eq.${child_id}&select=year_group&limit=1`, 'GET', undefined, serviceKey);
    const [childProfile] = profileRes.ok ? await profileRes.json() : [];
    const insertRes = await sbFetch('sessions', 'POST', {
      user_id: child_id, session_type: 'real_life_test',
      track: childProfile?.year_group || null, score, total_questions: 56,
      english_score: englishScore, maths_score: mathsScore,
      completed_at: new Date().toISOString(),
    }, serviceKey, { Prefer: 'return=representation' });
    if (!insertRes.ok) {
      const t = await insertRes.text();
      console.error('[submit-results] sessions insert error:', t.slice(0, 200));
      return res.status(500).json({ ok: false, error: 'Failed to save session results' });
    }
    const [savedSession] = await insertRes.json();
    session_id = savedSession?.id;
    await sbFetch(`guardian_papers?paper_code=eq.${cleanCode}`, 'PATCH',
      { session_id }, serviceKey, { Prefer: 'return=minimal' });
  }

  for (const row of qrRows) row.session_id = session_id;

  // 1. DELETE any existing question_results for this session (supports re-submission)
  if (session_id) {
    await sbFetch(`question_results?session_id=eq.${session_id}`, 'DELETE', undefined,
      serviceKey, { 'Prefer': 'return=minimal' });
  }

  // 2. INSERT question_results with correct/incorrect values
  if (session_id && qrRows.length) {
    const qrRes = await sbFetch('question_results', 'POST', qrRows, serviceKey, { 'Prefer': 'return=minimal' });
    if (!qrRes.ok) {
      const t = await qrRes.text();
      console.error('[submit-results] qr insert error:', t.slice(0, 200));
      return res.status(500).json({ ok: false, error: 'Failed to save per-question results' });
    }
  }

  // 3. PATCH sessions row with final scores + completed_at
  if (session_id) {
    const patchRes = await sbFetch(`sessions?id=eq.${session_id}`, 'PATCH', {
      score, total_questions: 56, english_score: englishScore,
      maths_score: mathsScore, completed_at: new Date().toISOString(),
    }, serviceKey, { 'Prefer': 'return=minimal' });
    if (!patchRes.ok) {
      console.error('[submit-results] session PATCH error:', (await patchRes.text()).slice(0, 200));
      return res.status(500).json({ ok: false, error: 'Failed to update session scores' });
    }
  }

  // 4. Recompute + persist stars / streaks / badges / stage. Falls back to a
  //    legacy progress_summary upsert if the Phase 2 columns are not migrated yet.
  const progress = await recomputeAndPersistProgress({
    sbFetch, serviceKey, childId: child_id, parentId: null,
    lastScore: score, lastTotal: 56, topicsToReview,
  });
  if (!progress) {
    const psRes = await sbFetch('progress_summary', 'POST', {
      user_id: child_id, last_score: score, last_total: 56,
      topics_to_review: topicsToReview,
      last_session_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }, serviceKey, { 'Prefer': 'resolution=merge-duplicates,return=minimal' });
    if (!psRes.ok) console.error('[submit-results] progress_summary error:', (await psRes.text()).slice(0, 200));
    try {
      const profile = await fetchChildYearGroup(sbFetch, child_id, serviceKey);
      await resetQuietWeeks(sbFetch, serviceKey, profile?.parent_id);
    } catch (_) { /* never block paper marking */ }
  }

  // 5. Stamp results_entered_at on guardian_papers
  await sbFetch(`guardian_papers?paper_code=eq.${cleanCode}`, 'PATCH',
    { results_entered_at: new Date().toISOString() }, serviceKey, { 'Prefer': 'return=minimal' });

  console.log(`[submit-results] ✅ paper ${cleanCode} — ${score}/56`);
  return res.status(200).json({
    ok: true, score, total: 56, english_score: englishScore,
    maths_score: mathsScore, topics_to_review: topicsToReview, results: resultDetails,
  });
}

// ══════════════════════════════════════════════════════════════
// MAIN HANDLER
// ══════════════════════════════════════════════════════════════
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ ok: false, error: 'SUPABASE_SERVICE_ROLE_KEY not configured' });

  // ── No-auth actions (paper_code is sufficient auth) ──────────
  const action = req.method === 'GET' ? req.query?.action : req.body?.action;
  if (action === 'get-paper')      return handleGetPaper(req, res, serviceKey);
  if (action === 'submit-results') return handleSubmitResults(req, res, serviceKey);

  // ── Client error logging (no auth; must NEVER throw or block the page) ──────
  // Writes one row per occurrence to client_errors. Always returns 200, even if
  // the table is missing or the insert fails — a logging failure is silent.
  if (action === 'log-error') {
    try {
      const b = req.body || {};
      const clamp = (v, n) => (v == null ? null : String(v).slice(0, n));
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      await sbFetch('client_errors', 'POST', {
        message:    clamp(b.message, 2000),
        page:       clamp(b.page, 200),
        url:        clamp(b.url, 500),
        user_id:    (typeof b.user_id === 'string' && uuidRe.test(b.user_id)) ? b.user_id : null,
        user_agent: clamp(b.user_agent, 400),
        stack:      clamp(b.stack, 2000),
      }, serviceKey, { Prefer: 'return=minimal' });
    } catch (_) { /* never surface a logging failure */ }
    return res.status(200).json({ ok: true });
  }

  // Remaining actions require POST + JWT ────────────────────────
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  // 1. Verify the caller's identity via their Supabase JWT
  const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return res.status(401).json({ ok: false, error: 'Missing Authorization header' });

  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${jwt}` },
  });
  if (!userRes.ok) return res.status(401).json({ ok: false, error: 'Invalid or expired session token' });
  const { id: parentId } = await userRes.json();

  // ── Telemetry: a topic sprint found no questions (loud, surfaces in Vercel logs) ──
  if (action === 'report-empty-pool') {
    console.error('[EMPTY-POOL] no questions served — parent:', parentId,
      'child:', req.body?.childId, 'topic:', req.body?.topic, 'year:', req.body?.yearGroup);
    return res.status(200).json({ ok: true });
  }

  if (action === 'save-paper') {
    try {
      return await handleSavePaper(req, res, serviceKey, parentId);
    } catch (e) {
      console.error('[save-paper] UNCAUGHT:', e && e.message, e && e.stack ? e.stack.slice(0, 400) : '');
      return res.status(500).json({ ok: false, error: 'save-paper failed: ' + (e && e.message ? e.message : String(e)) });
    }
  }

  // 2. Validate payload
  const { childId, session, questionResults, missedTopics } = req.body || {};
  if (!childId || !session || !Array.isArray(questionResults)) {
    return res.status(400).json({ ok: false, error: 'Missing required fields: childId, session, questionResults' });
  }

  // Defence-in-depth: never record a session that served no questions. This is
  // what produced the 0/0 topic_sprint rows. Logged loudly with the topic so an
  // empty/thin topic is identifiable even if the client guard is bypassed.
  if (!(Number(session.total_questions) >= 1)) {
    console.error('[save-session] REFUSED empty session — child:', childId,
      'type:', session.session_type, 'topic:', session.topic, 'year:', session.track);
    return res.status(400).json({ ok: false, error: 'Refusing to save a session with no questions' });
  }

  // 3. Verify access — direct student (childId === parentId) or parent owns this child
  let authorized = childId === parentId;
  if (!authorized) {
    const ownerRes = await sbFetch(
      `profiles?id=eq.${childId}&parent_id=eq.${parentId}&select=id`,
      'GET', undefined, serviceKey
    );
    const ownerRows = ownerRes.ok ? await ownerRes.json() : [];
    authorized = Array.isArray(ownerRows) && ownerRows.length > 0;
  }
  if (!authorized) {
    console.warn('[save-session] 403 — parentId:', parentId, 'tried to write childId:', childId);
    return res.status(403).json({ ok: false, error: 'Not authorised for this child' });
  }

  let parentSub;
  try {
    parentSub = await fetchParentSubscription(sbFetch, serviceKey, parentId);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Could not check subscription' });
  }
  const subscribed = hasPaidAccess(parentSub);
  const sessionType = session.session_type;
  if ((sessionType === 'full_mock' || sessionType === 'coached_mock' || sessionType === 'real_life_test') && !subscribed) {
    return res.status(402).json({ ok: false, error: 'Full papers need an active subscription or trial.' });
  }
  if (!subscribed) {
    const profileRes = await sbFetch(
      `profiles?id=eq.${childId}&select=free_sprints_used`,
      'GET', undefined, serviceKey
    );
    const [childProfile] = profileRes.ok ? await profileRes.json() : [];
    const used = typeof childProfile?.free_sprints_used === 'number' ? childProfile.free_sprints_used : 0;
    if (used >= FREE_SPRINT_ALLOWANCE) {
      return res.status(402).json({ ok: false, error: 'Free practice allowance used. Ask a parent to subscribe.' });
    }
  }

  // 4. INSERT session row → need the generated id for subsequent rows
  const sessionRow = {
    user_id:         childId,
    session_type:    session.session_type,
    track:           session.track,
    topic:           session.topic ?? null,
    score:           session.score,
    total_questions: session.total_questions,
    english_score:   session.english_score,
    maths_score:     session.maths_score,
  };
  let sessionInsertRes = await sbFetch('sessions', 'POST', sessionRow, serviceKey, {
    'Prefer': 'return=representation',
  });
  if (!sessionInsertRes.ok) {
    const text = await sessionInsertRes.text();
    // Self-heal: if the optional `topic` column isn't present yet (migration
    // add_topic_to_sessions.sql not run), retry without it so saving never breaks.
    if (/topic/i.test(text) && 'topic' in sessionRow) {
      console.warn('[save-session] `topic` column missing — retrying without it. Run migrations/add_topic_to_sessions.sql to enable topic recording.');
      const { topic, ...rowNoTopic } = sessionRow;
      sessionInsertRes = await sbFetch('sessions', 'POST', rowNoTopic, serviceKey, { 'Prefer': 'return=representation' });
    }
    if (!sessionInsertRes.ok) {
      const t2 = await sessionInsertRes.text();
      console.error('[save-session] sessions insert error:', t2.slice(0, 200));
      return res.status(500).json({ ok: false, error: 'Failed to insert session row' });
    }
  }
  const [savedSession] = await sessionInsertRes.json();
  const sessionId = savedSession?.id;

  // 5. INSERT question_results
  if (sessionId && questionResults.length > 0) {
    const qrRows = questionResults.map(q => ({
      session_id:    sessionId,
      user_id:       childId,
      question_id:   q.question_id,
      topic:         canonicalTopic(q.topic) || q.topic || null,
      question_type: q.question_type,
      correct:       q.correct,
    }));
    const qrRes = await sbFetch('question_results', 'POST', qrRows, serviceKey, {
      'Prefer': 'return=minimal',
    });
    if (!qrRes.ok) {
      const text = await qrRes.text();
      console.error('[save-session] question_results insert error:', text.slice(0, 200));
      return res.status(500).json({ ok: false, error: 'Failed to save question results' });
    }
  }

  // 6. INSERT student_question_history
  if (sessionId && questionResults.length > 0) {
    const seenAt = new Date().toISOString();
    const histRows = questionResults.map(q => ({
      student_id:  childId,
      user_id:     childId,
      question_id: q.question_id,
      seen_at:     seenAt,
    }));
    const histRes = await sbFetch('student_question_history', 'POST', histRows, serviceKey, {
      'Prefer': 'return=minimal',
    });
    if (!histRes.ok) {
      const text = await histRes.text();
      console.error('[save-session] student_question_history insert error:', text.slice(0, 200));
    }
  }

  // 7. Recompute + persist stars, streaks, badges, and stage from session history.
  //    If Phase 2 columns are missing, persistProgressSummary retries with the
  //    original fields so a finished Sprint is never lost.
  let progress = null;
  try {
    progress = await recomputeAndPersistProgress({
      sbFetch,
      serviceKey,
      childId,
      parentId,
      lastScore: session.score,
      lastTotal: session.total_questions,
      topicsToReview: missedTopics || [],
    });
  } catch (err) {
    console.error('[save-session] progress recompute failed (non-fatal):', err.message);
  }
  if (!progress) {
    const progressRow = {
      user_id:          childId,
      last_score:       session.score,
      last_total:       session.total_questions,
      topics_to_review: missedTopics || [],
      last_session_at:  new Date().toISOString(),
      updated_at:       new Date().toISOString(),
    };
    const psRes = await sbFetch('progress_summary', 'POST', progressRow, serviceKey, {
      'Prefer': 'resolution=merge-duplicates,return=minimal',
    });
    if (!psRes.ok) {
      const text = await psRes.text();
      console.error('[save-session] progress_summary upsert error:', text.slice(0, 200));
    }
    try {
      const profile = await fetchChildYearGroup(sbFetch, childId, serviceKey);
      await resetQuietWeeks(sbFetch, serviceKey, profile?.parent_id || parentId);
    } catch (_) { /* non-fatal */ }
  }

  // 8. Server-side increment of free_sprints_used (not trusted from client)
  let newFreeSprintsUsed = null;
  try {
    const isSubscribed = subscribed;

    if (!isSubscribed) {
      const profileRes = await sbFetch(
        `profiles?id=eq.${childId}&select=free_sprints_used`,
        'GET', undefined, serviceKey
      );
      const [childProfile] = profileRes.ok ? await profileRes.json() : [];
      const current = typeof childProfile?.free_sprints_used === 'number'
        ? childProfile.free_sprints_used : 0;
      newFreeSprintsUsed = current + 1;

      const fsuRes = await sbFetch(
        `profiles?id=eq.${childId}`,
        'PATCH',
        { free_sprints_used: newFreeSprintsUsed },
        serviceKey,
        { 'Prefer': 'return=minimal' }
      );
      if (!fsuRes.ok) {
        const text = await fsuRes.text();
        console.error('[save-session] free_sprints_used increment error:', text.slice(0, 200));
      } else {
        console.log(`[save-session] free_sprints_used incremented to ${newFreeSprintsUsed} for child ${childId}`);
      }
    }
  } catch (err) {
    console.error('[save-session] free_sprints increment failed (non-fatal):', err.message);
  }

  console.log('[save-session] ✅ session', sessionId, 'saved for child', childId);
  return res.status(200).json({ ok: true, sessionId, newFreeSprintsUsed, progress });
}
