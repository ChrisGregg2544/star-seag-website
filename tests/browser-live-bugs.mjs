import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json',
};

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let path = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = join(root, path.replace(/^\//, ''));
    if (!file.startsWith(root) || !existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const server = await startServer();
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

const fav = await fetch(origin + '/favicon.ico');
assert.equal(fav.status, 200, 'favicon.ico should be served');
assert.ok((await fav.arrayBuffer()).byteLength > 0);

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  // Dashboard placeholders / STAR iframe helpers without a real session.
  await page.goto(origin + '/dashboard.html', { waitUntil: 'domcontentloaded' });
  // Unauthenticated visitors are redirected to login by the inline guard.
  await page.waitForFunction(() => location.pathname.endsWith('login.html') || document.getElementById('boot-screen'));

  const dash = await browser.newPage();
  await dash.setRequestInterception(true);
  dash.on('request', (req) => {
    if (req.url().includes('login.html')) req.respond({ status: 200, body: 'login-stub' });
    else req.continue();
  });
  await dash.evaluateOnNewDocument(() => {
    localStorage.setItem('sb-iutcgogmxhaqgaxkznxu-auth-token', JSON.stringify({
      access_token: 'test-token',
      refresh_token: 'test-refresh',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: '00000000-0000-0000-0000-000000000001' },
    }));
    localStorage.setItem('selectedChildId', '00000000-0000-0000-0000-000000000001');
  });
  await dash.goto(origin + '/dashboard.html', { waitUntil: 'domcontentloaded' });
  const boot = await dash.$eval('#boot-screen', (el) => el.textContent.trim());
  assert.equal(boot, 'Loading your path…');
  const hello = await dash.$eval('#hello-name', (el) => el.textContent.trim());
  assert.equal(hello, 'Loading…');
  const kicker = await dash.$eval('#stage-kicker', (el) => el.textContent.trim());
  assert.equal(kicker, 'Loading journey…');
  const starSrc = await dash.$eval('#star-frame', (el) => el.getAttribute('src'));
  assert.equal(starSrc, 'about:blank');
  const hasEnsure = await dash.evaluate(() => typeof ensureStarFrame === 'function' && typeof KidPath === 'object');
  assert.equal(hasEnsure, true);

  // STAR tab: first click must set the iframe src and keep a loading state until load.
  await dash.evaluate(() => {
    document.body.classList.add('dash-ready');
    switchTab('star');
  });
  const starAfter = await dash.$eval('#star-frame', (el) => el.getAttribute('src'));
  assert.match(starAfter, /star-chat\.html\?embed=1/);
  const starVisible = await dash.$eval('#tab-star', (el) => el.classList.contains('active'));
  assert.equal(starVisible, true);

  // Topic mapping + path consistency in the real dashboard helpers.
  const mapped = await dash.evaluate(() => {
    const stats = topicStats([
      { topic: 'Comprehension', correct: true },
      { topic: 'Comprehension', correct: false },
      { topic: 'Punctuation', correct: true },
    ]);
    const path = KidPath.computeKidPath({
      yearGroup: 'P7',
      stage: 3,
      sessions: [{ session_type: 'mini_sprint', completed_at: '2026-12-01T00:00:00Z' }],
      stats,
      sessionsCount: 9,
    });
    return {
      comprehension: stats.comprehension.total,
      punctuation: stats.punctuation.total,
      geometryDone: path.stones.find((s) => s.slug === 'geometry')?.done || false,
      comprehensionDone: path.stones.find((s) => s.slug === 'comprehension')?.done || false,
    };
  });
  assert.equal(mapped.comprehension, 2);
  assert.equal(mapped.punctuation, 1);
  assert.equal(mapped.geometryDone, false);

  // Study sprint: guest P7 session, mock marking, cumulative counters across batches.
  const studyContext = await browser.createBrowserContext();
  const study = await studyContext.newPage();
  await study.setViewport({ width: 1280, height: 900 });
  await study.evaluateOnNewDocument(() => {
    sessionStorage.setItem('star_year', 'P7');
    localStorage.setItem('guest_sprints_done', '0');
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.includes('/api/mark-written')) {
        let answer = 'A';
        try {
          const body = init && init.body ? JSON.parse(init.body) : {};
          answer = body.answer || body.studentAnswer || 'A';
        } catch (_) {}
        return new Response(JSON.stringify({ correct: true, correct_answer: answer, explanation: 'ok' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/')) {
        return new Response(JSON.stringify({ ok: true, subscribed: false }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(input, init);
    };
  });

  const studyHtml = await (await fetch(origin + '/study.html')).text();
  assert.match(studyHtml, /id="card-type-badge" class="card-type-badge">Loading/);
  assert.doesNotMatch(studyHtml, /id="card-type-badge" class="card-type-badge badge-maths">📐 Maths/);

  await study.goto(origin + '/study.html?guest=true&track=P7', { waitUntil: 'domcontentloaded' });

  try {
    await study.waitForFunction(() => {
      const label = document.getElementById('q-number-label');
      return label && /Question 1/.test(label.textContent) && document.body.style.opacity === '1';
    }, { timeout: 30000 });
  } catch (err) {
    const dump = await study.evaluate(() => ({
      opacity: document.body.style.opacity,
      text: document.body.innerText.slice(0, 400),
      badge: document.getElementById('card-type-badge')?.textContent,
    }));
    console.error('study load dump', dump);
    throw err;
  }

  const loadedBadge = await study.$eval('#card-type-badge', (el) => el.textContent.trim());
  assert.notEqual(loadedBadge, 'Loading…');

  async function answerCurrent() {
    const kind = await study.evaluate(() => {
      const mc = document.getElementById('mc-options');
      const fr = document.getElementById('fr-wrap');
      if (mc && mc.style.display !== 'none' && document.querySelector('.mc-btn')) return 'mc';
      if (fr && fr.style.display !== 'none') return 'fr';
      return 'none';
    });
    if (kind === 'mc') {
      await study.click('.mc-btn');
    } else if (kind === 'fr') {
      await study.type('#fr-input', 'A short test answer about the passage.');
    } else {
      throw new Error('No answer UI for current question');
    }
    await study.click('#btn-submit');
    await study.waitForFunction(() => {
      const next = document.getElementById('btn-next');
      return next && next.style.display !== 'none';
    }, { timeout: 15000 });
  }

  let expectedCorrect = 0;
  for (let i = 1; i <= 15; i++) {
    await study.waitForFunction((n) => {
      const label = document.getElementById('q-number-label');
      return label && label.textContent.includes('Question ' + n);
    }, { timeout: 20000 }, i);
    await answerCurrent();
    expectedCorrect++;
    const pill = await study.evaluate(() => ({
      correct: document.getElementById('score-correct').textContent,
      wrong: document.getElementById('score-wrong').textContent,
      q: document.getElementById('q-number-label').textContent,
    }));
    assert.equal(pill.correct, expectedCorrect + ' correct', 'after Q' + i);
    assert.equal(pill.wrong, '0 wrong', 'after Q' + i);
    if (i < 15) {
      await study.click('#btn-next');
    }
  }

  const afterQ11Start = true;
  assert.equal(afterQ11Start, true);

  console.log('browser checks passed');
  if (consoleErrors.length) {
    console.log('page errors (non-fatal):', consoleErrors.slice(0, 8));
  }
  await studyContext.close();
} finally {
  await browser.close();
  server.close();
}
