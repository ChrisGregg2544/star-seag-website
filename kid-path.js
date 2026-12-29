/* Shared kid-dashboard topic + path helpers.
   Loaded by dashboard.html as a classic script (window.KidPath).
   Keep canonicalTopic() in lock-step with lib/progress.js. */
(function (root) {
  const ALL_TOPICS = [
    { slug: 'punctuation', name: 'Punctuation', study: 'punctuation' },
    { slug: 'grammar', name: 'Grammar', study: 'grammar' },
    { slug: 'spelling', name: 'Spelling', study: 'spelling' },
    { slug: 'vocabulary', name: 'Vocabulary', study: 'vocabulary' },
    { slug: 'comprehension', name: 'Comprehension', study: 'comprehension' },
    { slug: 'arithmetic', name: 'Arithmetic', study: 'arithmetic' },
    { slug: 'geometry', name: 'Geometry', study: 'geometry' },
    { slug: 'fractions_decimals', name: 'Fractions & Decimals', study: 'fractions_decimals' },
    { slug: 'measurement', name: 'Measurement', study: 'measurement' },
    { slug: 'statistics', name: 'Statistics', study: 'statistics' },
    { slug: 'algebra_sequences', name: 'Algebra & Sequences', study: 'algebra_sequences' },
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

  const CHECKPOINT_TYPES = { mini_sprint: 1, full_mock: 1, real_life_test: 1 };

  function canonicalTopic(topic) {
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

  function topicStats(qr) {
    const map = {};
    ALL_TOPICS.forEach(function (t) { map[t.slug] = { correct: 0, total: 0 }; });
    (qr || []).forEach(function (r) {
      const slug = canonicalTopic(r && r.topic);
      if (!slug) return;
      if (!map[slug]) map[slug] = { correct: 0, total: 0 };
      map[slug].total++;
      if (r.correct) map[slug].correct++;
    });
    return map;
  }

  function weakestTopics(stats, limit) {
    const mapped = ALL_TOPICS.map(function (t) {
      const s = stats[t.slug] || { correct: 0, total: 0 };
      const pct = s.total ? Math.round(s.correct / s.total * 100) : 0;
      return { slug: t.slug, name: t.name, study: t.study, pct: pct, total: s.total };
    });
    const attempted = mapped.filter(function (t) { return t.total > 0; }).sort(function (a, b) { return a.pct - b.pct; });
    const untried = mapped.filter(function (t) { return t.total === 0; });
    return attempted.concat(untried).slice(0, limit);
  }

  function isCheckpointSession(session) {
    return !!(session && CHECKPOINT_TYPES[session.session_type]);
  }

  function stageStartCount(stage) {
    return stage === 1 ? 0 : stage === 2 ? 3 : stage === 3 ? 8 : 16;
  }

  function sessionsInCurrentStage(sessions, stage) {
    const list = (sessions || []).filter(function (s) { return s && s.completed_at; })
      .slice()
      .sort(function (a, b) { return new Date(a.completed_at) - new Date(b.completed_at); });
    const start = stageStartCount(stage);
    return list.slice(start);
  }

  function checkpointDoneForStage(sessions, stage) {
    return sessionsInCurrentStage(sessions, stage).some(isCheckpointSession);
  }

  /**
   * Build the 4 topic sprints + checkpoint for the current stage.
   * A topic sprint is complete only when that topic has actually been practised.
   * The checkpoint is complete only when a checkpoint session exists in this stage.
   */
  function computeKidPath(opts) {
    const yearGroup = opts.yearGroup || 'P6';
    const stage = Number(opts.stage) || 1;
    const sessions = opts.sessions || [];
    const stats = opts.stats || topicStats(opts.questionResults || []);
    const baselineNeeded = !!opts.baselineNeeded;
    const sessionsCount = Number(opts.sessionsCount) || 0;

    if (baselineNeeded) {
      const stones = [];
      for (let i = 0; i < 3; i++) {
        stones.push({
          kind: 'checkpoint',
          title: 'Checkpoint ' + (i + 1),
          sub: 'Mixed questions to map strengths',
          topic: null,
          done: sessionsCount > i,
        });
      }
      let currentIdx = stones.findIndex(function (s) { return !s.done; });
      const allDone = currentIdx < 0;
      if (allDone) currentIdx = stones.length - 1;
      return { stones: stones, currentIdx: currentIdx, allDone: allDone, stage: stage };
    }

    const focus = weakestTopics(stats, 4);
    const stones = focus.map(function (topic) {
      const practised = (stats[topic.slug] && stats[topic.slug].total) > 0;
      return {
        kind: 'sprint',
        title: topic.name + ' Sprint',
        sub: practised ? (topic.pct + '% mastery') : 'Focused practice',
        topic: topic.study,
        slug: topic.slug,
        done: practised,
      };
    });

    const checkpointDone = checkpointDoneForStage(sessions, stage);
    stones.push({
      kind: 'checkpoint',
      title: (yearGroup === 'P7' && stage === 4) ? 'Exam Checkpoint' : 'Stage Checkpoint',
      sub: (yearGroup === 'P7' && stage === 4) ? 'Full mock paper' : 'Mixed questions, instant feedback',
      topic: null,
      done: checkpointDone,
    });

    let currentIdx = stones.findIndex(function (s) { return !s.done; });
    const allDone = currentIdx < 0;
    if (allDone) currentIdx = -1;
    return { stones: stones, currentIdx: currentIdx, allDone: allDone, stage: stage, focus: focus };
  }

  function liveScoreFromAnswers(globalAnswers) {
    let correct = 0, wrong = 0;
    (globalAnswers || []).forEach(function (a) {
      if (a === 'correct') correct++;
      else if (a === 'wrong') wrong++;
    });
    return { correct: correct, wrong: wrong };
  }

  const api = {
    ALL_TOPICS: ALL_TOPICS,
    canonicalTopic: canonicalTopic,
    topicStats: topicStats,
    weakestTopics: weakestTopics,
    isCheckpointSession: isCheckpointSession,
    computeKidPath: computeKidPath,
    liveScoreFromAnswers: liveScoreFromAnswers,
  };

  root.KidPath = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
