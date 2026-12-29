import { readFileSync, existsSync } from 'node:fs';
import { createContext, runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { canonicalTopic, normalizeQuestionResults, topicAccuracyMaps } from '../lib/progress.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadKidPath() {
  const src = readFileSync(join(root, 'kid-path.js'), 'utf8');
  const ctx = { window: {}, module: { exports: {} }, globalThis: {} };
  ctx.globalThis = ctx;
  runInNewContext(src, ctx);
  return ctx.module.exports.canonicalTopic ? ctx.module.exports : ctx.window.KidPath;
}

const KidPath = loadKidPath();
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

test('canonicalTopic maps live display labels and DB aliases to dashboard slugs', () => {
  const cases = {
    Comprehension: 'comprehension',
    comprehension_mc: 'comprehension',
    comprehension_written: 'comprehension',
    Punctuation: 'punctuation',
    'Fractions & Decimals': 'fractions_decimals',
    'Algebra & Sequences': 'algebra_sequences',
    algebra_sequences: 'algebra_sequences',
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(canonicalTopic(input), expected, input);
    assert.equal(KidPath.canonicalTopic(input), expected, 'browser ' + input);
  }
});

test('topic progress counts historical display-name rows, including Comprehension', () => {
  const qr = [
    { topic: 'Comprehension', correct: true },
    { topic: 'Comprehension', correct: false },
    { topic: 'comprehension_written', correct: true },
    { topic: 'Punctuation', correct: true },
    { topic: 'Algebra & Sequences', correct: false },
  ];
  const stats = KidPath.topicStats(qr);
  assert.equal(stats.comprehension.total, 3);
  assert.equal(stats.comprehension.correct, 2);
  assert.equal(stats.punctuation.total, 1);
  assert.equal(stats.algebra_sequences.total, 1);
  assert.equal(stats.geometry.total, 0);

  const maps = topicAccuracyMaps(normalizeQuestionResults(qr));
  assert.equal(maps.comprehension.total, 3);
  const englishTotal = ['punctuation', 'grammar', 'spelling', 'vocabulary', 'comprehension']
    .reduce((n, slug) => n + (stats[slug]?.total || 0), 0);
  assert.ok(englishTotal > 0, 'English accuracy can be computed after a sprint');
});

test('path steps only mark practised topics complete and hero does not contradict a finished checkpoint', () => {
  const stats = KidPath.topicStats([
    { topic: 'Comprehension', correct: true },
    { topic: 'Punctuation', correct: false },
  ]);
  const sessions = [
    { session_type: 'topic_sprint', completed_at: '2026-04-01T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-02T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-03T10:00:00Z' },
    { session_type: 'mini_sprint', completed_at: '2026-04-04T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-05T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-06T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-07T10:00:00Z' },
    { session_type: 'topic_sprint', completed_at: '2026-04-08T10:00:00Z' },
    { session_type: 'mini_sprint', completed_at: '2026-10-09T10:00:00Z' },
  ];
  const path = KidPath.computeKidPath({
    yearGroup: 'P7',
    stage: 3,
    sessions,
    stats,
    sessionsCount: sessions.length,
  });
  const sprintStones = path.stones.filter(s => s.kind === 'sprint');
  for (const stone of sprintStones) {
    const practised = (stats[stone.slug]?.total || 0) > 0;
    assert.equal(stone.done, practised, stone.title + ' completion must match practice');
  }
  assert.equal(path.stones.find(s => s.slug === 'comprehension')?.done, true);
  assert.equal(path.stones.find(s => s.slug === 'geometry')?.done || false, false);

  const allDonePath = KidPath.computeKidPath({
    yearGroup: 'P7',
    stage: 3,
    sessions,
    stats: KidPath.topicStats([
      { topic: 'Spelling', correct: false },
      { topic: 'Measurement', correct: false },
      { topic: 'Statistics', correct: false },
      { topic: 'Geometry', correct: false },
      { topic: 'Fractions & Decimals', correct: false },
    ]),
    sessionsCount: 18,
  });
  // Weakest practised topics fill the path; untried topics are not marked complete.
  assert.ok(allDonePath.stones.filter(s => s.kind === 'sprint').every(s => s.done));
  assert.equal(allDonePath.stones.at(-1).kind, 'checkpoint');
  assert.equal(allDonePath.stones.at(-1).done, true);
  assert.equal(allDonePath.allDone, true);
  assert.equal(allDonePath.currentIdx, -1);
});

test('live sprint counters stay cumulative across the 10-question batch boundary', () => {
  const answers = [];
  // First batch: 8 correct, 2 wrong — matches the live test at the start of Q11.
  for (let i = 0; i < 8; i++) answers.push('correct');
  answers.push('wrong', 'wrong');
  let live = KidPath.liveScoreFromAnswers(answers);
  assert.equal(live.correct, 8);
  assert.equal(live.wrong, 2);

  // Second batch previously reset the pill to only the latest 5 answers (3/2).
  answers.push('correct', 'correct', 'correct', 'wrong', 'wrong');
  live = KidPath.liveScoreFromAnswers(answers);
  assert.equal(live.correct, 11);
  assert.equal(live.wrong, 4);
  assert.equal(live.correct + live.wrong, 15);
});

test('dashboard and study polish: loading placeholders, STAR iframe boot, favicon.ico', () => {
  const dash = readFileSync(join(root, 'dashboard.html'), 'utf8');
  const study = readFileSync(join(root, 'study.html'), 'utf8');
  assert.match(dash, /id="boot-screen"/);
  assert.match(dash, /Loading your path/);
  assert.doesNotMatch(dash, /id="hello-name">Hi!</);
  assert.doesNotMatch(dash, /P6 Journey · Stage 1 of 4/);
  assert.match(dash, /ensureStarFrame/);
  assert.match(dash, /star-chat\.html\?embed=1/);
  assert.match(dash, /kid-path\.js/);
  assert.match(study, /function updateLiveScore/);
  assert.match(study, /id="card-type-badge" class="card-type-badge">Loading/);
  assert.doesNotMatch(study, /id="card-type-badge" class="card-type-badge badge-maths">📐 Maths/);
  assert.match(study, /q\._rawTopic \|\| q\.topic/);
  assert.equal(existsSync(join(root, 'favicon.ico')), true);
  const ico = readFileSync(join(root, 'favicon.ico'));
  assert.equal(ico[0], 0);
  assert.equal(ico[1], 0);
  assert.equal(ico[2], 1);
});

console.log('\n' + passed + ' tests passed');
