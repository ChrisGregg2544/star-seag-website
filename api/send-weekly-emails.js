/* ══════════════════════════════════════════════════════
   /api/send-weekly-emails.js
   Called every Sunday 18:00 UTC by Vercel Cron (vercel.json).
   Sends a weekly progress email to every parent whose child
   completed at least one session in the past 7 days.
   Quiet weeks (0 sessions) get up to 2 warm nudge emails.

   Required env vars:
     SUPABASE_SERVICE_ROLE_KEY
     RESEND_API_KEY
     CRON_SECRET
══════════════════════════════════════════════════════ */
import {
  canonicalTopic,
  computeStage,
  computeStreak,
  sprintsUntilCheckpoint,
  stageNames,
} from '../lib/progress.js';
import { listBillableChildren } from '../lib/billing.js';

export const config = { maxDuration: 60 };

const SUPABASE_URL = 'https://iutcgogmxhaqgaxkznxu.supabase.co';
const DASHBOARD_URL = 'https://www.staraitutor.co.uk/parent-dashboard.html';
const SPRINT_URL = 'https://www.staraitutor.co.uk/dashboard.html';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'chrisgregg2544@gmail.com';

const PARENT_TIPS = [
  'Try to keep each practice session to 20–30 minutes. Short, regular practice beats long, irregular sessions every time.',
  'After a session, ask your child to explain one question they found tricky. Teaching it back cements the understanding.',
  'Focus on one weak topic this week rather than trying to improve everything at once — small wins build confidence fast.',
  'Remind your child that mistakes are data, not failures. Every wrong answer tells you exactly what to work on next.',
  'Check in after sessions with "What did you find easy today?" before asking what was hard — it builds a positive habit.',
  'A quick 10-minute review of the previous session\'s wrong answers the next morning can double retention.',
  'If your child seems frustrated, take a break. Stressed brains don\'t retain information well — come back fresh.',
  'Celebrate consistency, not just scores. Turning up every day matters more than any single result.',
  'Try timing practice to match when your child is naturally alert — usually mid-morning or just after school.',
  'The SEAG exam rewards careful reading. Encourage your child to read each question twice before answering.',
];

function getISOWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

async function sbGet(path, serviceKey) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  if (!r.ok) {
    const text = await r.text();
    console.error(`[weekly-email] sbGet failed: ${path} → ${r.status} ${text.slice(0, 160)}`);
    return { ok: false, rows: [], error: text };
  }
  const rows = await r.json();
  return { ok: true, rows: Array.isArray(rows) ? rows : [], error: null };
}

async function sbPatch(path, body, serviceKey) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text();
    console.warn(`[weekly-email] PATCH ${path} failed: ${r.status} ${text.slice(0, 160)}`);
    return false;
  }
  return true;
}

const FRIENDLY_TOPIC = {
  punctuation:             'Punctuation',
  grammar:                 'Grammar',
  spelling:                'Spelling',
  vocabulary:              'Vocabulary',
  comprehension:           'Comprehension',
  comprehension_mc:        'Comprehension',
  comprehension_written:   'Comprehension (Written)',
  arithmetic:              'Arithmetic',
  geometry:                'Geometry',
  fractions_decimals:      'Fractions & Decimals',
  measurement:             'Measurement',
  statistics:              'Statistics',
  algebra_sequences:       'Algebra & Sequences',
};

function friendlyTopic(t) {
  if (!t) return '';
  return FRIENDLY_TOPIC[t] || String(t).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function avgPct(sessions) {
  if (!sessions.length) return null;
  const sum = sessions.reduce((acc, s) => {
    const total = Number(s.total_questions) || 0;
    const score = Number(s.score) || 0;
    return acc + (total > 0 ? (score / total) * 100 : 0);
  }, 0);
  return Math.round(sum / sessions.length);
}

export function weekTrendLabel(thisAvg, lastAvg, hadPriorSessions) {
  if (thisAvg == null || !Number.isFinite(thisAvg)) return 'Steady';
  if (!hadPriorSessions || lastAvg == null || !Number.isFinite(lastAvg)) return 'First week';
  const diff = Math.round(thisAvg - lastAvg);
  if (diff === 0) return 'Steady';
  return `${diff > 0 ? '+' : ''}${diff}% vs last week`;
}

export function praiseSentence(childName, stats) {
  const name = childName || 'your child';
  if (stats.strong && stats.strong.length) {
    return `This week, praise ${name} for ${stats.strong[0]} — that steady work is showing.`;
  }
  if ((stats.streak || 0) >= 3) {
    return `This week, praise ${name} for a ${stats.streak}-day practice streak. Turning up is the win.`;
  }
  if (stats.trend && /^\+\d+%/.test(stats.trend)) {
    return `This week, praise ${name} for lifting their average score. That jump is worth a smile at the table.`;
  }
  const n = stats.sessionCount || 0;
  return `This week, praise ${name} for finishing ${n} session${n === 1 ? '' : 's'}. Showing up is what builds exam confidence.`;
}

export function stageCheckpointLine(child) {
  const stage = Number(child.stage) || 1;
  const names = stageNames(child.year_group);
  const stageName = names[stage - 1] || names[0];
  const base = `Stage ${stage} of 4 · ${stageName}`;
  if (child.leveledUp) return `${base} · Levelled up this week!`;
  const remain = Number(child.sprintsRemaining);
  if (!Number.isFinite(remain) || remain <= 0) return `${base} · Stage Checkpoint is next`;
  return `${base} · ${remain} Sprint${remain === 1 ? '' : 's'} until the next Stage Checkpoint`;
}

export function buildChildStats(childId, sessions, questionResults, extras = {}) {
  const childSessions = sessions.filter(s => s.user_id === childId);
  if (childSessions.length === 0) return null;

  const sessionIds = new Set(childSessions.map(s => s.id));
  const childQR    = questionResults.filter(qr => sessionIds.has(qr.session_id));

  const thisAvg = avgPct(childSessions);
  const avg = thisAvg == null ? 0 : thisAvg;

  const topicMap = {};
  for (const qr of childQR) {
    const t = canonicalTopic(qr.topic) || 'other';
    if (!topicMap[t]) topicMap[t] = { correct: 0, total: 0 };
    topicMap[t].total++;
    if (qr.correct) topicMap[t].correct++;
  }

  const weak   = [];
  const strong = [];
  for (const [topic, { correct, total }] of Object.entries(topicMap)) {
    if (total < 3) continue;
    const pct = (correct / total) * 100;
    if (pct < 70)  weak.push(friendlyTopic(topic));
    if (pct >= 85) strong.push(friendlyTopic(topic));
  }

  const prior = extras.priorSessions || [];
  const lastAvg = avgPct(prior);
  const trend = weekTrendLabel(avg, lastAvg, prior.length > 0);
  const streak = extras.streak != null ? extras.streak : computeStreak(extras.allRecentSessions || childSessions);
  const yearGroup = extras.yearGroup || 'P6';
  const sessionsCount = extras.sessionsCount || childSessions.length;
  const stage = extras.stage || computeStage({
    yearGroup,
    sessions: extras.allRecentSessions || childSessions,
    questionResults: childQR,
    previousStage: extras.previousStage,
  });
  const priorStage = extras.priorStage || 1;
  const stats = {
    sessionCount: childSessions.length,
    avgPct: avg,
    weak,
    strong,
    trend,
    streak: Number(streak) || 0,
    stage,
    yearGroup,
    leveledUp: stage > priorStage,
    sprintsRemaining: sprintsUntilCheckpoint(stage, sessionsCount),
    recommendedTopic: extras.recommendedTopic || (weak[0] || ''),
  };
  stats.praise = praiseSentence(extras.childName, stats);
  stats.stageLine = stageCheckpointLine({ ...stats, year_group: yearGroup });
  return stats;
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildEmailHtml(parentName, children, tip) {
  const childSections = children.map(child => {
    const stats = child.stats || {};
    const sessionCount = Number(stats.sessionCount) || 0;
    const avgPctSafe = Number.isFinite(Number(stats.avgPct)) ? Number(stats.avgPct) : 0;
    const weak = Array.isArray(stats.weak) ? stats.weak : [];
    const strong = Array.isArray(stats.strong) ? stats.strong : [];
    const scoreEmoji = avgPctSafe >= 80 ? '🌟' : avgPctSafe >= 60 ? '⭐' : '💪';
    const trend = stats.trend || 'Steady';
    const streak = Number(stats.streak) || 0;
    const stageLine = stats.stageLine || stageCheckpointLine({ stage: stats.stage, year_group: child.year_group, sprintsRemaining: stats.sprintsRemaining, leveledUp: stats.leveledUp });
    const praise = stats.praise || praiseSentence(child.name, stats);

    const weakBadges = weak.length > 0
      ? weak.map(t =>
          `<span style="display:inline-block;background:#FFF3E0;color:#E65100;border:1px solid #FFB74D;` +
          `border-radius:99px;padding:3px 10px;font-size:12px;font-weight:700;margin:2px 3px 2px 0;">${escapeHtml(t)}</span>`
        ).join('')
      : `<span style="color:#6B7280;font-size:13px;">Nothing flagged this week 🎉</span>`;

    const strongSection = strong.length > 0
      ? `<div style="margin-top:12px;">
           <div style="font-size:11px;font-weight:800;color:#6B7280;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px;">💪 Strong areas</div>
           <div>${strong.map(t =>
             `<span style="display:inline-block;background:#F0FDF4;color:#166534;border:1px solid #86EFAC;` +
             `border-radius:99px;padding:3px 10px;font-size:12px;font-weight:700;margin:2px 3px 2px 0;">${escapeHtml(t)}</span>`
           ).join('')}</div>
         </div>`
      : '';

    return `
      <table width="100%" cellpadding="0" cellspacing="0"
        style="background:#FFFFFF;border:2px solid #FFE0B2;border-radius:12px;margin-bottom:20px;">
        <tr><td style="padding:16px 20px 18px;">
          <div style="font-size:15px;font-weight:800;color:#1F2937;margin-bottom:8px;">
            ${escapeHtml(child.name)}
            <span style="font-size:12px;font-weight:600;color:#9CA3AF;background:#F3F4F6;
              padding:2px 8px;border-radius:99px;margin-left:6px;">${escapeHtml(child.year_group || '')}</span>
          </div>
          <div style="font-size:13px;font-weight:700;color:#9A3412;margin-bottom:12px;">${escapeHtml(stageLine)}</div>

          <table width="100%" cellpadding="0" cellspacing="0"
            style="background:#FFF8F0;border-radius:10px;margin-bottom:14px;">
            <tr>
              <td align="center" style="padding:14px 0;border-right:1px solid #FFE0B2;width:33%;">
                <div style="font-size:24px;font-weight:900;color:#FF6D00;">${sessionCount}</div>
                <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;
                  letter-spacing:.05em;margin-top:2px;">Session${sessionCount !== 1 ? 's' : ''}</div>
              </td>
              <td align="center" style="padding:14px 0;border-right:1px solid #FFE0B2;width:34%;">
                <div style="font-size:24px;font-weight:900;color:#FF6D00;">${scoreEmoji} ${avgPctSafe}%</div>
                <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;
                  letter-spacing:.05em;margin-top:2px;">Avg Score</div>
              </td>
              <td align="center" style="padding:14px 0;width:33%;">
                <div style="font-size:16px;font-weight:900;color:#FF6D00;">${escapeHtml(trend)}</div>
                <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;
                  letter-spacing:.05em;margin-top:2px;">🔥 ${streak}-day streak</div>
              </td>
            </tr>
          </table>

          <div style="background:#FFF7ED;border:1px solid #FDBA74;border-radius:10px;padding:12px 14px;margin-bottom:14px;">
            <div style="font-size:11px;font-weight:800;color:#9A3412;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px;">💛 What to praise</div>
            <p style="margin:0;font-size:14px;color:#374151;line-height:1.6;">${escapeHtml(praise)}</p>
          </div>

          <div>
            <div style="font-size:11px;font-weight:800;color:#6B7280;text-transform:uppercase;
              letter-spacing:.06em;margin-bottom:6px;">📚 Topics to practise</div>
            <div>${weakBadges}</div>
          </div>
          ${strongSection}
        </td></tr>
      </table>`;
  }).join('');

  const greeting = children.length === 1
    ? `how <strong>${escapeHtml(children[0].name)}</strong> got on this week`
    : `how your children got on this week`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your Weekly STAR Progress Report</title>
</head>
<body style="margin:0;padding:0;background:#F3F4F6;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0"
    style="background:#F3F4F6;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">

        <tr><td style="background:linear-gradient(135deg,#FF6D00 0%,#FF8F00 100%);
          border-radius:14px 14px 0 0;padding:24px 28px 22px;">
          <div style="font-size:24px;font-weight:900;color:#FFFFFF;letter-spacing:-.4px;">
            ⭐ STAR AI Tutor
          </div>
          <div style="font-size:14px;color:rgba(255,255,255,.85);margin-top:4px;font-weight:600;">
            Weekly Progress Report
          </div>
        </td></tr>

        <tr><td style="background:#FFFFFF;padding:24px 28px 4px;
          border-left:1px solid #E5E7EB;border-right:1px solid #E5E7EB;">
          <p style="margin:0;font-size:15px;color:#374151;line-height:1.65;">
            Hi ${escapeHtml(parentName)},
          </p>
          <p style="margin:12px 0 20px;font-size:15px;color:#374151;line-height:1.65;">
            Here's ${greeting}.
          </p>
          ${childSections}
        </td></tr>

        <tr><td style="background:#FFFBF5;padding:18px 28px;
          border:1px solid #E5E7EB;border-top:2px solid #FFE0B2;">
          <div style="font-size:11px;font-weight:800;color:#9CA3AF;text-transform:uppercase;
            letter-spacing:.06em;margin-bottom:8px;">💡 Tip for this week</div>
          <p style="margin:0;font-size:14px;color:#374151;line-height:1.7;font-style:italic;">
            "${escapeHtml(tip)}"
          </p>
        </td></tr>

        <tr><td align="center" style="background:#FFFFFF;padding:24px 28px;
          border:1px solid #E5E7EB;border-top:none;">
          <a href="${DASHBOARD_URL}"
            style="display:inline-block;background:#FF6D00;color:#FFFFFF;text-decoration:none;
              font-weight:800;font-size:14px;padding:14px 36px;border-radius:12px;
              letter-spacing:.03em;box-shadow:0 4px 0 #C45000;">
            Go to Dashboard &rarr;
          </a>
          <p style="margin:16px 0 0;font-size:13px;color:#6B7280;line-height:1.6;">
            Or start a quick Sprint:
            <a href="${SPRINT_URL}" style="color:#FF6D00;font-weight:800;text-decoration:underline;">www.staraitutor.co.uk/dashboard.html</a>
          </p>
        </td></tr>

        <tr><td style="background:#F9FAFB;border-radius:0 0 14px 14px;padding:16px 28px;
          border:1px solid #E5E7EB;border-top:none;">
          <p style="margin:0;font-size:12px;color:#9CA3AF;line-height:1.7;text-align:center;">
            STAR AI Tutor &middot;
            <a href="https://www.staraitutor.co.uk"
              style="color:#9CA3AF;text-decoration:underline;">staraitutor.co.uk</a><br>
            You're receiving this as a STAR subscriber.
            Log in to your dashboard to manage your preferences.
          </p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export function buildQuietWeekHtml(parentName, children) {
  const lines = (children || []).map(child => {
    const topic = child.recommendedTopic ? friendlyTopic(child.recommendedTopic) : 'a favourite topic';
    return `<p style="margin:0 0 10px;font-size:15px;color:#374151;line-height:1.65;">
      ${escapeHtml(child.name || 'Your child')} could try one 5-minute Sprint on <strong>${escapeHtml(topic)}</strong> to get momentum back.
    </p>`;
  }).join('') || `<p style="margin:0 0 10px;font-size:15px;color:#374151;line-height:1.65;">One quick 5-minute Sprint is enough to get momentum back.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>A gentle STAR nudge</title>
</head>
<body style="margin:0;padding:0;background:#F3F4F6;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F3F4F6;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
        <tr><td style="background:linear-gradient(135deg,#FF6D00 0%,#FF8F00 100%);
          border-radius:14px 14px 0 0;padding:24px 28px 22px;">
          <div style="font-size:24px;font-weight:900;color:#FFFFFF;letter-spacing:-.4px;">⭐ STAR AI Tutor</div>
          <div style="font-size:14px;color:rgba(255,255,255,.85);margin-top:4px;font-weight:600;">A gentle nudge</div>
        </td></tr>
        <tr><td style="background:#FFFFFF;padding:24px 28px;border-left:1px solid #E5E7EB;border-right:1px solid #E5E7EB;">
          <p style="margin:0 0 12px;font-size:15px;color:#374151;line-height:1.65;">Hi ${escapeHtml(parentName)},</p>
          <p style="margin:0 0 12px;font-size:15px;color:#374151;line-height:1.65;">
            No sessions landed this week, and that is completely okay. Rest weeks happen.
            If it helps, one short Sprint is enough to pick the habit back up — no catch-up marathon needed.
          </p>
          ${lines}
        </td></tr>
        <tr><td align="center" style="background:#FFFFFF;padding:8px 28px 24px;border:1px solid #E5E7EB;border-top:none;">
          <a href="${SPRINT_URL}"
            style="display:inline-block;background:#FF6D00;color:#FFFFFF;text-decoration:none;
              font-weight:800;font-size:14px;padding:14px 36px;border-radius:12px;
              letter-spacing:.03em;box-shadow:0 4px 0 #C45000;">
            Start a quick Sprint &rarr;
          </a>
          <p style="margin:16px 0 0;font-size:13px;color:#6B7280;line-height:1.6;">
            Parent dashboard:
            <a href="${DASHBOARD_URL}" style="color:#FF6D00;font-weight:800;text-decoration:underline;">www.staraitutor.co.uk/parent-dashboard.html</a>
          </p>
        </td></tr>
        <tr><td style="background:#F9FAFB;border-radius:0 0 14px 14px;padding:16px 28px;border:1px solid #E5E7EB;border-top:none;">
          <p style="margin:0;font-size:12px;color:#9CA3AF;line-height:1.7;text-align:center;">
            STAR AI Tutor · <a href="https://www.staraitutor.co.uk" style="color:#9CA3AF;text-decoration:underline;">staraitutor.co.uk</a><br>
            You're receiving this as a STAR subscriber.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function buildErrorSummaryHtml(groups, total) {
  const rows = groups.map(g => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;font-weight:800;color:#b91c1c;text-align:center;">${g.count}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;font-weight:800;color:#1d4ed8;text-align:center;">${g.users || '—'}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#374151;white-space:nowrap;">${escapeHtml(g.page)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;font-size:12px;color:#111;">${escapeHtml(g.message)}</td>
    </tr>`).join('');
  const distinct = groups.length;
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width:660px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
      <tr><td style="background:#b91c1c;padding:18px 22px;">
        <div style="font-size:18px;font-weight:900;color:#fff;">⚠️ STAR error report</div>
        <div style="font-size:13px;color:rgba(255,255,255,.85);margin-top:3px;">${total} error${total !== 1 ? 's' : ''} across ${distinct} distinct issue${distinct !== 1 ? 's' : ''} in the past 7 days</div>
      </td></tr>
      <tr><td style="padding:6px 22px 18px;">
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:12px;">
          <tr style="text-align:left;">
            <th style="padding:8px 10px;border-bottom:2px solid #eee;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;text-align:center;">Count</th>
            <th style="padding:8px 10px;border-bottom:2px solid #eee;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;text-align:center;">Users</th>
            <th style="padding:8px 10px;border-bottom:2px solid #eee;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;">Page</th>
            <th style="padding:8px 10px;border-bottom:2px solid #eee;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em;">Error</th>
          </tr>
          ${rows}
        </table>
        <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;line-height:1.6;">
          Grouped by page + message. <strong>Count</strong> = total occurrences; <strong>Users</strong> = distinct signed-in accounts affected (&ldquo;&mdash;&rdquo; = only signed-out/anonymous). Individual rows are in <code>client_errors</code> for per-user detail. Only sent in weeks with errors.
        </p>
      </td></tr>
    </table></body></html>`;
}

async function sendResend(resendKey, to, subject, html) {
  const emailRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${resendKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'STAR AI Tutor <no-reply@staraitutor.co.uk>',
      to:   [to],
      subject,
      html,
    }),
  });
  return emailRes;
}

export default async function handler(req, res) {
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorised' });
  }

  const dry = req.query.dry === 'true';

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY not configured' });

  try {
    await sbGet('questions?select=id&limit=1', serviceKey);
    console.log('[weekly-emails] Supabase keep-alive ping ok');
  } catch (e) {
    console.warn('[weekly-emails] keep-alive ping failed (continuing):', e.message);
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (!dry && !resendKey) return res.status(500).json({ error: 'RESEND_API_KEY not configured' });

  const now = Date.now();
  const weekStart = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const priorWeekStart = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();
  const tip = PARENT_TIPS[getISOWeek(new Date()) % PARENT_TIPS.length];

  let subsRes = await sbGet(
    'parent_subscriptions?subscription_status=in.(active,trialing)&select=parent_id,quiet_weeks_nudged,last_weekly_email_at',
    serviceKey
  );
  if (!subsRes.ok) {
    subsRes = await sbGet(
      'parent_subscriptions?subscription_status=in.(active,trialing)&select=parent_id',
      serviceKey
    );
  }
  const subs = subsRes.rows;
  if (subs.length === 0) {
    console.log('[weekly-email] No active subscribers — nothing to send');
    return res.status(200).json({ ok: true, sent: 0, skipped: 0 });
  }

  const parentIds = subs.map(s => s.parent_id).join(',');

  const [parentsRes, childrenRes] = await Promise.all([
    sbGet(`profiles?id=in.(${parentIds})&select=id,name,year_group,parent_id,parent_name,parent_email,archived_at`, serviceKey),
    sbGet(`profiles?parent_id=in.(${parentIds})&select=id,name,year_group,parent_id,archived_at`, serviceKey),
  ]);
  let parents = parentsRes.rows;
  let linkedChildren = childrenRes.rows;
  if (!parentsRes.ok || !childrenRes.ok) {
    const [parentsFallback, childrenFallback] = await Promise.all([
      sbGet(`profiles?id=in.(${parentIds})&select=id,name,year_group,parent_id,parent_name,parent_email`, serviceKey),
      sbGet(`profiles?parent_id=in.(${parentIds})&select=id,name,year_group,parent_id`, serviceKey),
    ]);
    parents = parentsFallback.rows;
    linkedChildren = childrenFallback.rows;
  }
  const familyProfiles = [...parents, ...linkedChildren];
  const allChildren = [];
  for (const sub of subs) {
    allChildren.push(...listBillableChildren(sub.parent_id, familyProfiles));
  }

  const childIds = allChildren.map(c => c.id);
  if (childIds.length === 0) {
    console.log('[weekly-email] No children found for subscribers');
    return res.status(200).json({ ok: true, sent: 0, skipped: subs.length });
  }

  const childIdList = childIds.join(',');
  const [weeklyRes, priorRes, progressRes] = await Promise.all([
    sbGet(
      `sessions?user_id=in.(${childIdList})&completed_at=gte.${weekStart}` +
      `&select=id,user_id,score,total_questions,session_type,completed_at`,
      serviceKey
    ),
    sbGet(
      `sessions?user_id=in.(${childIdList})&completed_at=gte.${priorWeekStart}&completed_at=lt.${weekStart}` +
      `&select=id,user_id,score,total_questions,session_type,completed_at`,
      serviceKey
    ),
    sbGet(
      `progress_summary?user_id=in.(${childIdList})&select=user_id,stars,current_streak,longest_streak,current_stage,badges,sessions_completed,strongest_topic,weakest_topic,topics_to_review,last_session_at`,
      serviceKey
    ),
  ]);

  const weeklySessions = weeklyRes.rows;
  const priorSessions = priorRes.rows;
  let progressRows = progressRes.rows;
  if (!progressRes.ok) {
    const fallback = await sbGet(
      `progress_summary?user_id=in.(${childIdList})&select=user_id,current_streak,sessions_completed,strongest_topic,weakest_topic,topics_to_review,last_session_at`,
      serviceKey
    );
    progressRows = fallback.rows;
  }
  const progressByChild = Object.fromEntries(progressRows.map(p => [p.user_id, p]));

  let questionResults = [];
  if (weeklySessions.length > 0) {
    const sessionIds = weeklySessions.map(s => s.id).join(',');
    const qrRes = await sbGet(
      `question_results?session_id=in.(${sessionIds})&select=session_id,user_id,topic,correct`,
      serviceKey
    );
    questionResults = qrRes.rows;
  }

  const parentMap       = Object.fromEntries(parents.map(p => [p.id, p]));
  const childrenByParent = {};
  for (const sub of subs) {
    childrenByParent[sub.parent_id] = listBillableChildren(sub.parent_id, familyProfiles);
  }

  let sent = 0, skipped = 0;
  const dryResults = [];

  for (const sub of subs) {
    const parent = parentMap[sub.parent_id];
    if (!parent?.parent_email) {
      console.log(`[weekly-email] Skipping ${sub.parent_id} — no email on profile`);
      skipped++;
      continue;
    }

    const children = childrenByParent[sub.parent_id] || [];
    const activeChildren = children
      .map(child => {
        const ps = progressByChild[child.id] || {};
        const childWeek = weeklySessions.filter(s => s.user_id === child.id);
        const childPrior = priorSessions.filter(s => s.user_id === child.id);
        const sessionsCount = Number(ps.sessions_completed) || (childWeek.length + childPrior.length);
        const stage = Number(ps.current_stage) || computeStage({
          yearGroup: child.year_group,
          sessions: childWeek.concat(childPrior),
          previousStage: 1,
        });
        const priorStage = computeStage({
          yearGroup: child.year_group,
          sessions: childPrior,
          previousStage: 1,
        });
        const recommended = ps.weakest_topic
          || (Array.isArray(ps.topics_to_review) && ps.topics_to_review[0]?.topic)
          || (Array.isArray(ps.topics_to_review) && typeof ps.topics_to_review[0] === 'string' ? ps.topics_to_review[0] : null);
        return {
          ...child,
          recommendedTopic: recommended,
          stats: buildChildStats(child.id, weeklySessions, questionResults, {
            priorSessions: childPrior,
            yearGroup: child.year_group,
            childName: child.name,
            sessionsCount,
            stage,
            priorStage: Math.min(stage, priorStage || 1),
            previousStage: ps.current_stage,
            streak: ps.current_streak,
            recommendedTopic: recommended,
            allRecentSessions: childWeek.concat(childPrior),
          }),
        };
      })
      .filter(child => child.stats !== null);

    const greeting  = (parent.parent_name || parent.name || 'there').split(' ')[0];
    const dateLabel = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

    if (activeChildren.length === 0) {
      const nudged = Number(sub.quiet_weeks_nudged) || 0;
      if (nudged >= 2) {
        console.log(`[weekly-email] Skipping ${parent.parent_email} — quiet-week nudges already sent twice`);
        skipped++;
        continue;
      }
      const quietChildren = children.map(child => {
        const ps = progressByChild[child.id] || {};
        const recommended = ps.weakest_topic
          || (Array.isArray(ps.topics_to_review) && (ps.topics_to_review[0]?.topic || ps.topics_to_review[0]))
          || 'mixed';
        return { name: child.name, year_group: child.year_group, recommendedTopic: recommended };
      });
      const html = buildQuietWeekHtml(greeting, quietChildren);
      const subject = `A gentle STAR nudge — ${dateLabel}`;

      if (dry) {
        console.log(`[weekly-email] DRY — would send quiet-week nudge to ${parent.parent_email}`);
        dryResults.push({
          to: parent.parent_email,
          subject,
          type: 'quiet_week',
          quiet_weeks_nudged: nudged,
          children: quietChildren,
          html,
        });
        sent++;
        continue;
      }

      try {
        const emailRes = await sendResend(resendKey, parent.parent_email, subject, html);
        if (emailRes.ok) {
          sent++;
          await sbPatch(
            `parent_subscriptions?parent_id=eq.${sub.parent_id}`,
            { quiet_weeks_nudged: nudged + 1, last_weekly_email_at: new Date().toISOString(), updated_at: new Date().toISOString() },
            serviceKey
          );
          console.log(`[weekly-email] ✅ Quiet-week nudge sent to ${parent.parent_email}`);
        } else {
          const errText = await emailRes.text();
          console.error(`[weekly-email] ❌ Resend error for ${parent.parent_email}:`, errText.slice(0, 200));
          skipped++;
        }
      } catch (e) {
        console.error(`[weekly-email] ❌ Exception for ${parent.parent_email}:`, e.message);
        skipped++;
      }
      continue;
    }

    const html      = buildEmailHtml(greeting, activeChildren, tip);
    const subject   = `Your weekly STAR progress report — ${dateLabel}`;

    if (dry) {
      console.log(`[weekly-email] DRY — would send to ${parent.parent_email}`);
      dryResults.push({
        to:       parent.parent_email,
        subject,
        type:     'weekly_report',
        children: activeChildren.map(c => ({ name: c.name, year_group: c.year_group, stats: c.stats })),
        html,
      });
      sent++;
      continue;
    }

    try {
      const emailRes = await sendResend(resendKey, parent.parent_email, subject, html);
      if (emailRes.ok) {
        sent++;
        await sbPatch(
          `parent_subscriptions?parent_id=eq.${sub.parent_id}`,
          { quiet_weeks_nudged: 0, last_weekly_email_at: new Date().toISOString(), updated_at: new Date().toISOString() },
          serviceKey
        );
        console.log(
          `[weekly-email] ✅ Sent to ${parent.parent_email}` +
          ` (${activeChildren.length} child${activeChildren.length !== 1 ? 'ren' : ''})`
        );
      } else {
        const errText = await emailRes.text();
        console.error(`[weekly-email] ❌ Resend error for ${parent.parent_email}:`, errText.slice(0, 200));
        skipped++;
      }
    } catch (e) {
      console.error(`[weekly-email] ❌ Exception for ${parent.parent_email}:`, e.message);
      skipped++;
    }
  }

  console.log(`[weekly-email] Complete — sent:${sent} skipped:${skipped}${dry ? ' (DRY RUN)' : ''}`);

  let errorDigest = { total: 0, groups: [], emailed: false };
  try {
    const errRes = await sbGet(
      `client_errors?created_at=gte.${weekStart}&select=page,message,created_at,user_id&order=created_at.desc&limit=2000`,
      serviceKey
    );
    const errRows = errRes.rows;
    if (Array.isArray(errRows) && errRows.length > 0) {
      const map = {};
      for (const e of errRows) {
        const page = e.page || '(unknown)';
        const msg  = (e.message || '(no message)').slice(0, 160);
        const key  = page + '||' + msg;
        if (!map[key]) map[key] = { page, message: msg, count: 0, userSet: new Set() };
        map[key].count++;
        if (e.user_id) map[key].userSet.add(e.user_id);
      }
      const groups = Object.values(map)
        .map(g => ({ page: g.page, message: g.message, count: g.count, users: g.userSet.size }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 40);
      errorDigest = { total: errRows.length, groups, emailed: false };

      if (!dry && resendKey) {
        const digestRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'STAR AI Tutor <no-reply@staraitutor.co.uk>',
            to: [ADMIN_EMAIL],
            subject: `⚠️ STAR error report — ${errRows.length} error${errRows.length !== 1 ? 's' : ''} this week`,
            html: buildErrorSummaryHtml(groups, errRows.length),
          }),
        });
        errorDigest.emailed = digestRes.ok;
        if (digestRes.ok) console.log(`[weekly-email] error digest sent to ${ADMIN_EMAIL} — ${errRows.length} errors, ${groups.length} distinct`);
        else console.error('[weekly-email] error digest send failed:', (await digestRes.text()).slice(0, 200));
      }
    } else {
      console.log('[weekly-email] no client errors this week — no digest sent');
    }
  } catch (e) {
    console.error('[weekly-email] error digest step failed (non-fatal):', e.message);
  }

  if (dry) return res.status(200).json({ ok: true, dry: true, wouldSend: sent, skipped, emails: dryResults, errorDigest });
  return res.status(200).json({ ok: true, sent, skipped, errorDigest: { total: errorDigest.total, distinct: errorDigest.groups.length, emailed: errorDigest.emailed } });
}
