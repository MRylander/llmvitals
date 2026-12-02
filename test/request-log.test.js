'use strict';

// Request log + workload-accounting composites.
//
// Covers intents/request-log.md: active→idle completion detection (a
// slot observed active in the previous poll and idle in the current one
// completes), the entry fields and the timing model (start = first
// active observation; prompt phase ≈ start → first decoded token; gen
// phase ≈ first decoded token → completion; an unobservable phase
// renders `--`), last-20 retention with newest-first rendering, and no
// false entries for never-active or still-active slots.
//
// Covers the workload-accounting additions to intents/metrics.md: KV-cache prompt hit
// rate and the all-time average gen/prompt speeds, zero denominators
// rendering `--` (never NaN).
//
// Pure functions are unit-tested through the window.llmvitals surface;
// log behavior is driven through llmvitals.tickSlots(now) with
// injectable timestamps — no test waits for a real 1000 ms tick
// (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const SLOTS_URL = `${BASE}/slots`;
const METRICS_URL = `${BASE}/metrics`;

const jsonResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  json: () => Promise.resolve(body),
});

const textResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  text: () => Promise.resolve(body),
});

const metricsDoc = (m) =>
  Object.entries(m)
    .map(([name, value]) => `${name} ${value}`)
    .join('\n') + '\n';

// Slot shapes.
const idleSlot = (id) => ({ id, is_processing: false, speculative: false, n_ctx: 4096 });

const activeSlot = (id, { nDecoded = 0, nRemain = 100, nPrompt = 50, nCtx = 4096 } = {}) => ({
  id,
  is_processing: true,
  speculative: false,
  n_ctx: nCtx,
  id_task: 7,
  n_prompt_tokens: nPrompt,
  n_prompt_tokens_processed: nPrompt,
  n_prompt_tokens_cache: 0,
  params: {},
  next_token: [{ n_decoded: nDecoded, n_remain: nRemain, has_next_token: true, has_new_line: false }],
});

async function withPage(url, fn) {
  const page = createPage({ url });
  try {
    await fn(page);
  } finally {
    if (page.window.llmvitals) page.window.llmvitals.stop();
    page.window.close();
  }
}

const card = (page, id) => page.document.getElementById(id).textContent;

function logRows(page) {
  return [...page.document.querySelectorAll('#request-log-body tr')];
}

/**
 * Grab the page's pure functions from a throwaway page. They are pure —
 * no DOM or server access — so a single jsdom realm suffices for the
 * whole unit-test section.
 */
function pureFns() {
  const page = createPage({ url: 'http://localhost/' });
  const api = page.window.llmvitals;
  const fns = {
    completionStats: api.completionStats,
    cacheHitPct: api.cacheHitPct,
    allTimeRate: api.allTimeRate,
  };
  api.stop();
  page.window.close();
  return fns;
}

// ---------------------------------------------------------------------------
// Pure math (intents/request-log.md, intents/metrics.md)
// ---------------------------------------------------------------------------

test('completionStats: duration from start→completion; speeds from the two phases', () => {
  const { completionStats } = pureFns();
  // start = 0, first decoded at 2000 ms, completion at 7000 ms;
  // 100 tokens, 50 prompt tokens.
  const s = completionStats(0, 2000, 7000, 100, 50);
  assert.equal(s.durationSec, 7, 'duration = 7 s');
  assert.equal(s.genTps, 100 / 5, 'gen speed = 100 tokens over 5 s = 20');
  assert.equal(s.promptTps, 50 / 2, 'prompt speed = 50 tokens over 2 s = 25');
});

test('completionStats: an unobservable phase renders null (`--`), never NaN or 0', () => {
  const { completionStats } = pureFns();
  // Never decoded: no firstDecodedTime -> both speeds unobservable.
  assert.equal(completionStats(0, null, 5000, 0, 40).genTps, null, 'no decoded tokens: no gen speed');
  assert.equal(completionStats(0, null, 5000, 0, 40).promptTps, null, 'no decoded tokens: no prompt speed');
  // Prompt phase collapsed to zero (first token observed immediately).
  assert.equal(completionStats(0, 0, 5000, 10, 40).promptTps, null, 'zero prompt duration: no prompt speed');
  // Gen phase collapsed to zero (whole request inside one poll gap).
  assert.equal(completionStats(0, 5000, 5000, 10, 40).genTps, null, 'zero gen duration: no gen speed');
  // Missing start: no duration either.
  assert.equal(completionStats(null, 2000, 7000, 100, 50).durationSec, null, 'no start: no duration');
  // No NaN anywhere.
  const s = completionStats(null, null, null, null, null);
  assert.ok(!Number.isNaN(s.durationSec) && !Number.isNaN(s.genTps) && !Number.isNaN(s.promptTps),
    'all-null input yields all-null output, never NaN');
});

test('cacheHitPct: cached/(cached+processed)*100; zero denominator -> null', () => {
  const { cacheHitPct } = pureFns();
  assert.equal(cacheHitPct(30, 70), 30, '30 of 100 cached = 30 %');
  assert.equal(cacheHitPct(50, 50), 50);
  assert.equal(cacheHitPct(50, 0), 100, 'everything cached');
  assert.equal(cacheHitPct(0, 0), null, 'no prompt tokens at all -> unknown, not NaN');
  assert.equal(cacheHitPct(null, 10), null, 'missing cached counter');
  assert.equal(cacheHitPct(10, null), null, 'missing processed counter');
  assert.equal(cacheHitPct(0, 100), 0, 'nothing cached is 0 %, known not unknown');
});

test('allTimeRate: total/seconds; zero denominator or missing input -> null', () => {
  const { allTimeRate } = pureFns();
  assert.equal(allTimeRate(1000, 20), 50, '1000 tokens / 20 s = 50 tok/s');
  assert.equal(allTimeRate(0, 0), null, '0/0 -> unknown, not NaN');
  assert.equal(allTimeRate(0, 20), 0, 'zero tokens over time is 0, known');
  assert.equal(allTimeRate(null, 20), null, 'missing counter');
  assert.equal(allTimeRate(1000, null), null, 'missing seconds counter');
  assert.equal(allTimeRate(1000, -5), null, 'negative denominator');
  assert.equal(allTimeRate(Number.POSITIVE_INFINITY, 20), null, 'non-finite counter');
});

// ---------------------------------------------------------------------------
// Completion detection (intents/request-log.md)
// ---------------------------------------------------------------------------

test('transition: idle -> active (n_decoded 0) -> active (n_decoded 100) -> idle emits exactly one row', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0), idleSlot(1)]));
    await llmvitals.tickSlots(T0);

    // First active observation: request start (no decoded tokens yet).
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0, nPrompt: 50 }), idleSlot(1)]));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(llmvitals.state.requestLog.length, 0, 'no entry while the request is still running');

    // Second active observation: first decoded tokens (100 of them).
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 100, nPrompt: 50 }), idleSlot(1)]));
    await llmvitals.tickSlots(T0 + 3000);
    assert.equal(llmvitals.state.requestLog.length, 0, 'still running: no entry yet');

    // Completion: observed idle in this poll.
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0), idleSlot(1)]));
    await llmvitals.tickSlots(T0 + 8000);

    const log = llmvitals.state.requestLog;
    assert.equal(log.length, 1, 'exactly one entry');
    const e = log[0];
    assert.equal(e.slot, 0, 'slot id recorded');
    assert.equal(e.tokens, 100, 'tokens = final n_decoded');
    assert.equal(e.durationSec, 7, 'duration = completion (T0+8 s) - start (T0+1 s) = 7 s');
    assert.equal(e.genTps, 100 / 5, 'gen speed = 100 / (8 s - 3 s) = 20');
    assert.equal(e.promptTps, 50 / 2, 'prompt speed = 50 / (3 s - 1 s) = 25');

    // Rendered: exactly one row, newest-first (it is the only row).
    const rows = logRows(page);
    assert.equal(rows.length, 1, 'one table row');
    const cells = [...rows[0].children].map((td) => td.textContent);
    assert.deepEqual(cells.slice(1), ['0', '100', '7 s', '20 tok/s', '25 tok/s'],
      `row cells (slot, tokens, duration, gen, prompt): ${JSON.stringify(cells)}`);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('no false entries: a slot that never goes active emits nothing', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0), idleSlot(1)]));
    for (let i = 0; i < 5; i++) await llmvitals.tickSlots(T0 + i * 1000);
    assert.equal(llmvitals.state.requestLog.length, 0, 'never-active: no entries');
    assert.equal(logRows(page).length, 0, 'no rows rendered');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('no false entries: a slot still active in the final poll emits nothing', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0 + 1000);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 42 })]));
    await llmvitals.tickSlots(T0 + 4000);
    assert.equal(llmvitals.state.requestLog.length, 0, 'active at the end: no completion observed');
    assert.equal(logRows(page).length, 0, 'no rows rendered');

    // Only once it goes idle does the single entry appear.
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0 + 6000);
    assert.equal(llmvitals.state.requestLog.length, 1, 'the later idle observation completes it');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('no false entries: a failed /slots fetch neither creates entries nor resets timing state', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 30 })]));
    await llmvitals.tickSlots(T0 + 1000);

    page.fetchStub.set(SLOTS_URL, () => Promise.reject(new Error('fetch failed: connection refused')));
    await llmvitals.tickSlots(T0 + 2000);
    assert.equal(llmvitals.state.requestLog.length, 0, 'a dropped poll is not a completion');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0 + 3000);
    const e = llmvitals.state.requestLog[0];
    assert.equal(e.tokens, 30, 'the timing state survived the failed poll');
    assert.equal(e.genTps, 30 / 2, 'first decoded at T0+1 s, completion at T0+3 s');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('unobservable phase: a request with zero decoded tokens logs tokens 0 and `--` speeds', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0 + 2000);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0 + 5000);

    assert.equal(llmvitals.state.requestLog.length, 1);
    const e = llmvitals.state.requestLog[0];
    assert.equal(e.tokens, 0);
    assert.equal(e.genTps, null, 'never decoded: no gen speed');
    assert.equal(e.promptTps, null, 'never decoded: no prompt speed');
    const row = logRows(page)[0].textContent;
    assert.ok(!row.includes('NaN'), `no NaN rendered: ${row}`);
    assert.match(row, /--/, 'unobservable phases render --');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Retention (last 20, oldest evicted, newest first)
// ---------------------------------------------------------------------------

test('retention: 21 completions -> 20 rows kept, oldest evicted, newest-first', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    const log = llmvitals.state.requestLog;
    for (let i = 1; i <= 21; i++) {
      // A full cycle per request: one active poll, one idle poll. The
      // token count is the cycle number, so eviction is observable.
      page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: i })]));
      await llmvitals.tickSlots(T0 + (i - 1) * 2000);
      page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
      await llmvitals.tickSlots(T0 + (i - 1) * 2000 + 1000);
    }
    assert.equal(log.length, 20, 'cap of 20 entries');
    assert.equal(log[0].tokens, 2, 'the oldest (cycle 1) was evicted');
    assert.equal(log[19].tokens, 21, 'the newest is the last stored entry');

    const rows = logRows(page);
    assert.equal(rows.length, 20, '20 rendered rows');
    assert.equal(rows[0].children[2].textContent, '21', 'row 0 is the newest (cycle 21)');
    assert.equal(rows[19].children[2].textContent, '2', 'the last row is the oldest surviving (cycle 2)');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Composites (intents/metrics.md)
// ---------------------------------------------------------------------------

test('composites: cached 30 / prompt 70 -> 30 %; both zero -> `--`, no NaN', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:prompt_tokens_cached_total': 30,
      'llamacpp:prompt_tokens_total': 70,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'cache-hit'), '30 %', '30/(30+70) = 30 %');

    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:prompt_tokens_cached_total': 0,
      'llamacpp:prompt_tokens_total': 0,
    })));
    await llmvitals.tickMetrics(T0 + 1000);
    assert.equal(card(page, 'cache-hit'), '--', 'zero denominator -> --, not NaN');
    const d = llmvitals.state.metricsDerived;
    assert.ok(!Number.isNaN(d.cacheHitPct), 'state value is not NaN');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('composites: all-time avg gen 1000 tokens / 20 s -> 50 tok/s; 0/0 -> `--`', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:tokens_predicted_total': 1000,
      'llamacpp:tokens_predicted_seconds_total': 20,
      'llamacpp:prompt_tokens_total': 300,
      'llamacpp:prompt_seconds_total': 12,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'avg-gen-tps'), '50 tok/s', '1000/20 = 50 tok/s');
    assert.equal(card(page, 'avg-prompt-tps'), '25 tok/s', '300/12 = 25 tok/s');

    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:tokens_predicted_total': 0,
      'llamacpp:tokens_predicted_seconds_total': 0,
      'llamacpp:prompt_tokens_total': 0,
      'llamacpp:prompt_seconds_total': 0,
    })));
    await llmvitals.tickMetrics(T0 + 1000);
    assert.equal(card(page, 'avg-gen-tps'), '--', '0/0 -> --, not NaN');
    assert.equal(card(page, 'avg-prompt-tps'), '--', '0/0 -> --, not NaN');
    const d = llmvitals.state.metricsDerived;
    assert.ok(!Number.isNaN(d.allTimeGenTps), 'state value is not NaN');
    assert.ok(!Number.isNaN(d.allTimePromptTps), 'state value is not NaN');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});
