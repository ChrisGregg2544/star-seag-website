/* ══════════════════════════════════════════════════════
   Answer checking (both server-side; answers never sent to the client).
   Default (no action): AI marking for written answers.
     Accepts { question_id, studentAnswer } → { pass, feedback, explanation }
   ?action=check: multiple-choice / maths free-response verification.
     Accepts { question_id, answer } → { correct, correct_answer, explanation }
   Both require a valid Supabase JWT and count toward the 200/day cap.
══════════════════════════════════════════════════════ */
export const config = { maxDuration: 15 };

import { FREE_SPRINT_ALLOWANCE, hasPaidAccess } from '../lib/billing.js';

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';
const ALLOWED_ORIGINS = [
  'https://staraitutor.co.uk',
  'https://www.staraitutor.co.uk',
  'https://star-seag-website.vercel.app',
];
const DAILY_CALL_CAP = 200;

async function callerMayMark(userId, serviceKey, childId) {
  let subRes = await fetch(
    `${SUPABASE_URL}/rest/v1/parent_subscriptions?parent_id=eq.${userId}&select=subscription_status,past_due_since,updated_at&limit=1`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  if (!subRes.ok) {
    subRes = await fetch(
      `${SUPABASE_URL}/rest/v1/parent_subscriptions?parent_id=eq.${userId}&select=subscription_status,updated_at&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
  }
  const subRows = subRes.ok ? await subRes.json() : [];
  const sub = Array.isArray(subRows) ? subRows[0] : null;
  if (hasPaidAccess(sub)) return true;

  const targetId = childId || userId;
  const profileRes = await fetch(
    `${SUPABASE_URL}/rest/v1/profiles?id=eq.${targetId}&select=id,parent_id,free_sprints_used&limit=1`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  const profiles = profileRes.ok ? await profileRes.json() : [];
  const profile = Array.isArray(profiles) ? profiles[0] : null;
  if (!profile) return false;
  if (profile.id !== userId && profile.parent_id !== userId) return false;
  const used = typeof profile.free_sprints_used === 'number' ? profile.free_sprints_used : 0;
  return used < FREE_SPRINT_ALLOWANCE;
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

async function verifyJwt(req, serviceKey) {
  const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${jwt}` },
  });
  if (!r.ok) return null;
  const user = await r.json();
  return user?.id || null;
}

// Increment today's usage counter; fails open (returns 0) if the api_usage
// table / RPC is not present, so the endpoint never breaks.
async function bumpUsage(userId, serviceKey) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/increment_api_usage`, {
      method: 'POST',
      headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: userId }),
    });
    if (!r.ok) return 0;
    return Number(await r.json()) || 0;
  } catch {
    return 0;
  }
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ error: 'Server auth not configured' });

  const userId = await verifyJwt(req, serviceKey);
  if (!userId) return res.status(401).json({ error: 'Please sign in.' });

  const childId = req.body?.childId || req.body?.child_id || null;
  const allowed = await callerMayMark(userId, serviceKey, childId);
  if (!allowed) {
    return res.status(402).json({ error: 'A subscription is needed to keep marking answers.' });
  }

  const usage = await bumpUsage(userId, serviceKey);
  if (usage > DAILY_CALL_CAP) {
    return res.status(429).json({ error: "You've reached today's marking limit — come back tomorrow!" });
  }

  // action=check — multiple-choice / maths free-response verification (merged from check-answer)
  if (req.query.action === 'check') {
    const { question_id: qid, answer } = req.body || {};
    if (!qid) return res.status(400).json({ error: 'Missing question_id' });
    let row;
    try {
      const r = await fetch(
        `${SUPABASE_URL}/rest/v1/questions?id=eq.${encodeURIComponent(qid)}&select=correct_answer,explanation`,
        { headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}` } }
      );
      if (!r.ok) throw new Error('lookup HTTP ' + r.status);
      row = (await r.json())?.[0];
    } catch (e) {
      console.error('[check] lookup error:', e.message);
      return res.status(500).json({ error: 'Could not check answer' });
    }
    if (!row) return res.status(404).json({ error: 'Question not found' });
    const correctAnswer = String(row.correct_answer ?? '');
    const norm = s => String(s ?? '').toLowerCase().replace(/²/g, '2').replace(/\^2/g, '2').replace(/\s+/g, ' ').trim();
    return res.status(200).json({
      correct: norm(answer) === norm(correctAnswer),
      correct_answer: correctAnswer,
      explanation: row.explanation || '',
    });
  }

  const { question_id, studentAnswer } = req.body || {};
  if (!question_id || studentAnswer == null) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  if (String(studentAnswer).trim().length === 0) {
    return res.status(200).json({ pass: false, feedback: 'No answer was given.' });
  }

  // Look up the question text + model answer server-side (never sent by the client)
  let question, correctAnswer, explanation;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/questions?id=eq.${encodeURIComponent(question_id)}&select=question_text,correct_answer,explanation`,
      { headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}` } }
    );
    if (!r.ok) throw new Error('lookup HTTP ' + r.status);
    const row = (await r.json())?.[0];
    if (!row) return res.status(404).json({ error: 'Question not found' });
    question      = row.question_text || '';
    correctAnswer = String(row.correct_answer ?? '');
    explanation   = row.explanation || '';
  } catch (e) {
    console.error('[mark-written] lookup error:', e.message);
    return res.status(500).json({ error: 'Could not load question' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  const prompt = `You are marking a comprehension question for a Northern Ireland P6/P7 pupil (age 10–11) sitting the SEAG Transfer Test.

Question: ${question}
Model answer: ${correctAnswer}
Pupil's answer: ${studentAnswer}

Award a PASS if the pupil captures the correct meaning, even with:
- Minor spelling mistakes or typos
- Paraphrasing or different wording from the model answer
- Missing capital letters or incomplete sentences
- Partial phrasing that still conveys the key point

Award a FAIL if the answer is wrong, irrelevant, off-topic, or completely misses the key point.

Reply with JSON only, no other text:
{"pass": true, "feedback": "One short encouraging sentence explaining what was right or what was missing."}`;

  let responseText;
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 120,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('[mark-written] Anthropic error:', response.status, err.slice(0, 200));
      throw new Error('Anthropic HTTP ' + response.status);
    }

    const data = await response.json();
    responseText = (data.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('');
  } catch (e) {
    console.error('[mark-written] fetch error:', e.message);
    // Fallback: whitespace-normalised exact match
    const norm = s => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
    const pass = norm(studentAnswer) === norm(correctAnswer);
    return res.status(200).json({ pass, feedback: '', explanation, _fallback: true });
  }

  // Parse JSON from Claude's response
  const clean = responseText.replace(/```json|```/g, '').trim();
  let result;
  try {
    result = JSON.parse(clean);
  } catch (e) {
    // Best-effort extraction if JSON parse fails
    const lc = clean.toLowerCase();
    const pass = lc.includes('"pass":true') || lc.includes('"pass": true');
    result = { pass, feedback: '' };
  }

  return res.status(200).json({
    pass:     !!result.pass,
    feedback: (result.feedback || '').trim(),
    explanation
  });
}
