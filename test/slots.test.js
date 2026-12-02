'use strict';

// Slots: the per-slot grid.
//
// Covers intents/slots.md: the per-slot GEN/IDLE state machine, live
// per-slot tok/s from n_decoded deltas (first active sample renders
// "—", never 0 or NaN), progress % and context usage % formulas with
// zero-denominator guards, the params subset that exist, IDLE
// placeholders for slots missing from /slots (count from
// /props.total_slots), and the aggregate gen tok/s supersession (sum of
// live per-slot rates while any slot is active, gauge fallback).
//
// Pure functions (rate/percent/aggregate math) are unit-tested through
// the window.llmvitals surface; card behavior is driven through
// llmvitals.tickSlots(now) with injectable timestamps — no test waits
// for a real 1000 ms tick (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const SLOTS_URL = `${BASE}/slots`;
const METRICS_URL = `${BASE}/metrics`;
const PROPS_URL = `${BASE}/props`;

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

// Slot shapes: idle slots carry only id/is_processing/
// speculative/n_ctx (next_token is ABSENT — the gotcha under test);
// active slots carry the task + next_token[0] shape.
const idleSlot = (id) => ({ id, is_processing: false, speculative: false, n_ctx: 4096 });

const activeSlot = (id, { nDecoded = 0, nRemain = 100, nPrompt = 100, nCtx = 4096, params = {} } = {}) => ({
  id,
  is_processing: true,
  speculative: false,
  n_ctx: nCtx,
  id_task: 7,
  n_prompt_tokens: nPrompt,
  n_prompt_tokens_processed: nPrompt,
  n_prompt_tokens_cache: 0,
  params,
  next_token: [{ n_decoded: nDecoded, n_remain: nRemain, has_next_token: true, has_new_line: false }],
});

// The props subset the page reads.
const propsWithSlots = (totalSlots) => ({
  model_alias: 'mock-model',
  build_info: { version: 'b9999-mock', backend: 'CPU' },
  total_slots: totalSlots,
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

/**
 * Grab the page's pure functions from a throwaway page. They are pure —
 * no DOM or server access — so a single jsdom realm suffices for the
 * whole unit-test section.
 */
function pureFns() {
  const page = createPage({ url: 'http://localhost/' });
  const api = page.window.llmvitals;
  const fns = {
    slotTpsRate: api.slotTpsRate,
    slotProgressPct: api.slotProgressPct,
    slotContextPct: api.slotContextPct,
    aggregateGenTps: api.aggregateGenTps,
  };
  api.stop();
  page.window.close();
  return fns;
}

// ---------------------------------------------------------------------------
// Pure math (intents/slots.md "Per-slot state machine", "Aggregate")
// ---------------------------------------------------------------------------

test('slotTpsRate: Δn_decoded/Δt; unknown samples or Δt ≤ 0 -> null; negative delta clamps to 0', () => {
  const { slotTpsRate } = pureFns();
  assert.equal(slotTpsRate(10, 50, 2), 20, 'Δ40 over 2 s = 20/s');
  assert.equal(slotTpsRate(null, 50, 2), null, 'missing previous sample');
  assert.equal(slotTpsRate(10, null, 2), null, 'missing current sample');
  assert.equal(slotTpsRate(10, 50, 0), null, 'Δt = 0');
  assert.equal(slotTpsRate(10, 50, -5), null, 'clock went backwards');
  assert.equal(slotTpsRate(50, 10, 2), 0, 'negative delta (task restart) clamps to 0');
});

test('slotProgressPct: n_decoded/(n_decoded+n_remain)*100; zero denominator -> null', () => {
  const { slotProgressPct } = pureFns();
  assert.equal(slotProgressPct(50, 50), 50);
  assert.equal(slotProgressPct(0, 100), 0);
  assert.equal(slotProgressPct(30, 70), 30);
  assert.equal(slotProgressPct(0, 0), null, 'zero denominator guarded');
  assert.equal(slotProgressPct(null, 50), null, 'missing n_decoded');
  assert.equal(slotProgressPct(50, null), 100, 'missing n_remain treated as 0 remain');
});

test('slotContextPct: (n_decoded+n_prompt_tokens)/n_ctx*100; n_ctx missing or ≤ 0 -> null', () => {
  const { slotContextPct } = pureFns();
  assert.ok(Math.abs(slotContextPct(50, 100, 4096) - (150 / 4096) * 100) < 1e-9,
    '(50+100)/4096 * 100');
  assert.equal(slotContextPct(50, 100, 0), null, 'n_ctx = 0');
  assert.equal(slotContextPct(50, 100, null), null, 'n_ctx missing');
  assert.equal(slotContextPct(50, 100, -1), null, 'n_ctx negative');
  assert.equal(slotContextPct(50, null, 4096), (50 / 4096) * 100, 'missing prompt tokens treated as 0');
  assert.equal(slotContextPct(null, 100, 4096), null, 'missing n_decoded');
});

test('aggregateGenTps: sum of active live rates while any slot is active, gauge otherwise', () => {
  const { aggregateGenTps } = pureFns();
  assert.equal(aggregateGenTps([10, 20], 42.5), 30, 'two active slots: 10 + 20');
  assert.equal(aggregateGenTps([20], 42.5), 20, 'one active slot');
  assert.equal(aggregateGenTps([null], 42.5), 0, 'active slot without a rate yet contributes 0');
  assert.equal(aggregateGenTps([], 42.5), 42.5, 'no active slots -> gauge');
  assert.equal(aggregateGenTps([], null), null, 'no active slots, no gauge -> unknown');
});

// ---------------------------------------------------------------------------
// Slot cards (intents/slots.md "Per-slot state machine", "Slot count")
// ---------------------------------------------------------------------------

test('cards: one active + one idle slot -> two cards, GEN and IDLE; the idle shape (no next_token) never throws', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWithSlots(2)));
    await llmvitals.tickProps();
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 10 }),
      idleSlot(1), // no next_token, no params — the idle guard shape
    ]));
    await llmvitals.tickSlots(T0);

    assert.ok(page.document.getElementById('slot-card-0'), 'slot 0 card rendered');
    assert.ok(page.document.getElementById('slot-card-1'), 'slot 1 card rendered');
    assert.equal(card(page, 'slot-state-0'), 'GEN', 'active slot shows GEN');
    assert.equal(card(page, 'slot-state-1'), 'IDLE', 'idle slot shows IDLE');
    assert.equal(card(page, 'slot-tps-0'), '—', 'first active sample has no prior value -> unknown, not 0/NaN');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('cards: live per-slot tok/s from n_decoded deltas — 10 -> 50 over 2 s renders 20 tok/s', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 10 })]));
    await llmvitals.tickSlots(T0);
    assert.equal(card(page, 'slot-tps-0'), '—', 'no rate before a second active sample');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 50 })]));
    await llmvitals.tickSlots(T0 + 2000);
    assert.ok(Math.abs(llmvitals.state.slots[0].tps - 20) <= 1, `live rate ≈ 20 tok/s: ${llmvitals.state.slots[0].tps}`);
    assert.equal(card(page, 'slot-tps-0'), '20 tok/s');

    // active -> idle resets the timing state: the next task starts at —.
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0 + 3000);
    assert.equal(card(page, 'slot-state-0'), 'IDLE');
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 3 })]));
    await llmvitals.tickSlots(T0 + 4000);
    assert.equal(card(page, 'slot-tps-0'), '—', 'fresh task after idle: no prior value again');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('cards: progress % and context % match the formulas for a known sample (50/50 -> 50 %, 150/4096)', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 50, nRemain: 50, nPrompt: 100, nCtx: 4096 }),
    ]));
    await llmvitals.tickSlots(T0);

    const s = llmvitals.state.slots[0];
    assert.equal(s.progressPct, 50, 'progress = 50/(50+50) = 50 %');
    assert.ok(Math.abs(s.ctxPct - (150 / 4096) * 100) < 1e-9, `ctx = (50+100)/4096: ${s.ctxPct}`);
    assert.equal(card(page, 'slot-progress-0'), 'progress 50 %');
    assert.equal(card(page, 'slot-ctx-0'), 'ctx 3.7 %');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('cards: total_slots = 4 while /slots reports 2 slots -> 4 cards, 2 of them IDLE placeholders', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWithSlots(4)));
    await llmvitals.tickProps();
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 10 }),
      idleSlot(1),
    ]));
    await llmvitals.tickSlots(T0);

    for (let id = 0; id < 4; id++) {
      assert.ok(page.document.getElementById(`slot-card-${id}`), `slot ${id} card rendered`);
    }
    assert.equal(card(page, 'slot-state-0'), 'GEN');
    assert.equal(card(page, 'slot-state-1'), 'IDLE');
    assert.equal(card(page, 'slot-state-2'), 'IDLE', 'unreported slot is an IDLE placeholder');
    assert.equal(card(page, 'slot-state-3'), 'IDLE', 'unreported slot is an IDLE placeholder');
    assert.equal(card(page, 'slot-tps-2'), '—', 'placeholder shows unknown rate');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('cards: an active slot shows the params subset that exist; absent fields are omitted, idle shows none', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, {
        nDecoded: 5,
        params: { temperature: 0.8, top_k: 40, n_predict: 256, seed: 42 },
      }),
      idleSlot(1),
    ]));
    await llmvitals.tickSlots(T0);

    const params = card(page, 'slot-params-0');
    assert.match(params, /temperature 0\.8/);
    assert.match(params, /top_k 40/);
    assert.match(params, /n_predict 256/);
    assert.match(params, /seed 42/);
    assert.ok(!params.includes('top_p'), 'absent top_p is omitted');
    assert.ok(!params.includes('min_p'), 'absent min_p is omitted');
    assert.equal(card(page, 'slot-params-1'), '', 'idle slot: no params');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Aggregate gen tok/s supersession (intents/slots.md, intents/metrics.md)
// ---------------------------------------------------------------------------

test('aggregate: two active slots at 10 and 20 tok/s -> 30, superseding the gauge (even across later metrics ticks)', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:predicted_tokens_seconds': 42.5,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'gen-tps'), '42.5', 'no active slots yet: the gauge');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 0 }),
      activeSlot(1, { nDecoded: 10 }),
    ]));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(card(page, 'gen-tps'), '0', 'active but no rates known yet: sum of known rates is 0');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 20 }), // Δ20/2 s = 10 tok/s
      activeSlot(1, { nDecoded: 50 }), // Δ40/2 s = 20 tok/s
    ]));
    await llmvitals.tickSlots(T0 + 3000);
    assert.equal(card(page, 'gen-tps'), '30', '10 + 20 = 30, not the gauge');

    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:predicted_tokens_seconds': 42.5,
    })));
    await llmvitals.tickMetrics(T0 + 4000);
    assert.equal(card(page, 'gen-tps'), '30', 'a later metrics tick does not regress to the gauge while slots are active');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('aggregate: no active slots -> the predicted_tokens_seconds gauge is shown', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:predicted_tokens_seconds': 42.5,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'gen-tps'), '42.5');

    // An active slot finishes between polls -> back to the gauge.
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 7 })]));
    await llmvitals.tickSlots(T0 + 1000);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0), idleSlot(1)]));
    await llmvitals.tickSlots(T0 + 2000);
    assert.equal(card(page, 'gen-tps'), '42.5', 'all idle: gauge fallback');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Error behavior and polling cadence
// ---------------------------------------------------------------------------

test('cards: a failed /slots fetch keeps the last-rendered cards and never throws', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 10 })]));
    await llmvitals.tickSlots(T0);
    assert.equal(card(page, 'slot-state-0'), 'GEN');

    page.fetchStub.set(SLOTS_URL, () => Promise.reject(new Error('fetch failed: connection refused')));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(card(page, 'slot-state-0'), 'GEN', 'last-known slot cards kept');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('cards: a non-2xx /slots response keeps the last-rendered cards', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0), idleSlot(1)]));
    await llmvitals.tickSlots(T0);

    page.fetchStub.set(SLOTS_URL, () => jsonResponse('server error', 500));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(card(page, 'slot-state-0'), 'IDLE', 'non-2xx keeps last-known cards');
  });
});

test('slots interval is registered at the poll cadence and the exposed callback fires a fetch', async () => {
  await withPage('http://localhost/?poll=250', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.timers.slotsMs, 250, 'slots cadence follows ?poll=');
    assert.equal(typeof llmvitals.timers.fireSlots, 'function');
    const regs = llmvitals.timers.registered.filter((t) => t.name === 'slots');
    assert.equal(regs.length, 1, 'slots interval registered exactly once');
    assert.equal(regs[0].ms, 250);

    let fired = 0;
    page.fetchStub.set(SLOTS_URL, () => { fired += 1; return jsonResponse([]); });
    llmvitals.timers.fireSlots();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fired, 1, 'the exposed interval callback fetches /slots');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});
