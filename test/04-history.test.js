'use strict';

// M4: history + charts.
//
// Covers intents/history.md: rolling capped history (90 chart /
// 30 sparkline, oldest evicted), the data-driven chart contract
// (gridlines, scaled line, y-scale pure function, empty series draws
// nothing), session peak/average labels, per-slot sparkline buffers
// that grow only while a slot is active (and reset on active → idle),
// and the sampling of one history point per successful /slots poll.
//
// Drawing is asserted on the recorded 2D-context calls from the 00
// harness canvas stub — the page has no real canvas in tests
// (intents/architecture.md). Pure functions are unit-tested through
// the window.llmvitals surface; no test waits for a real 1000 ms tick.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage, makeRecordingContext } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const SLOTS_URL = `${BASE}/slots`;

const jsonResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  json: () => Promise.resolve(body),
});

// Slot shapes (same fixtures as test/03-slots.test.js).
const idleSlot = (id) => ({ id, is_processing: false, speculative: false, n_ctx: 4096 });

const activeSlot = (id, { nDecoded = 0, nRemain = 100, nPrompt = 100, nCtx = 4096 } = {}) => ({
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

function api() {
  const page = createPage({ url: 'http://localhost/' });
  const api = page.window.llmvitals;
  api.stop();
  page.window.close();
  return api;
}

// The data line of a recording context: the beginPath .. stroke slice
// ending at the LAST stroke call (gridline strokes precede it).
function lastPath(calls) {
  let strokeIdx = -1;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].name === 'stroke') { strokeIdx = i; break; }
  }
  if (strokeIdx === -1) return null;
  let beginIdx = -1;
  for (let i = strokeIdx - 1; i >= 0; i--) {
    if (calls[i].name === 'beginPath') { beginIdx = i; break; }
  }
  return calls.slice(beginIdx, strokeIdx + 1).map((c) => ({ name: c.name, args: c.args }));
}

// ---------------------------------------------------------------------------
// Caps and buffers (intents/history.md "Caps")
// ---------------------------------------------------------------------------

test('caps: named constants — 90 for charts, 30 for sparklines', () => {
  const a = api();
  assert.equal(a.CHART_CAP, 90, 'chart buffer cap is the named constant 90');
  assert.equal(a.SPARKLINE_CAP, 30, 'sparkline buffer cap is the named constant 30');
});

test('pushCapped: 120 pushes leave 90 in a chart buffer and 30 in a sparkline buffer, oldest evicted', () => {
  const { pushCapped, CHART_CAP, SPARKLINE_CAP } = api();
  const chart = [];
  for (let i = 0; i < 120; i++) pushCapped(chart, i, CHART_CAP);
  assert.equal(chart.length, 90, '120 samples capped to 90');
  assert.equal(chart[0], 30, 'oldest (0..29) evicted');
  assert.equal(chart[89], 119, 'newest kept at the end');

  const spark = [];
  for (let i = 0; i < 120; i++) pushCapped(spark, i, SPARKLINE_CAP);
  assert.equal(spark.length, 30, '120 samples capped to 30');
  assert.equal(spark[0], 90, 'oldest (0..89) evicted');
  assert.equal(spark[29], 119, 'newest kept at the end');
});

test('pushCapped: non-finite values are never pushed', () => {
  const { pushCapped, CHART_CAP } = api();
  const buf = [];
  pushCapped(buf, NaN, CHART_CAP);
  pushCapped(buf, Infinity, CHART_CAP);
  pushCapped(buf, null, CHART_CAP);
  assert.deepEqual(buf, [], 'NaN/Infinity/null never enter a buffer');
});

// ---------------------------------------------------------------------------
// Y-scale (intents/history.md "The chart contract")
// ---------------------------------------------------------------------------

test('yScale: a known series maps to the expected pixel mapping', () => {
  const { yScale } = api();
  const scale = yScale([0, 10, 30], 90);
  assert.equal(scale.max, 30, 'max of the series');
  assert.equal(scale.toY(0), 90, 'v = 0 sits at the bottom');
  assert.equal(scale.toY(30), 0, 'v = max sits at the top');
  assert.ok(Math.abs(scale.toY(10) - 60) < 1e-9, `v = 10 -> 90 - (10/30)*90 = 60: ${scale.toY(10)}`);
});

test('yScale: an all-zero (or empty) series has a fixed scale and never produces NaN', () => {
  const { yScale } = api();
  const zero = yScale([0, 0, 0], 40);
  assert.ok(Number.isFinite(zero.toY(0)), `all-zero toY(0) is finite: ${zero.toY(0)}`);
  assert.equal(zero.toY(0), 40, 'all-zero series sits at the bottom');
  const empty = yScale([], 40);
  assert.ok(Number.isFinite(empty.toY(0)), 'empty series: no NaN');
});

test('seriesPeak / seriesAvg: [10, 20, 30] -> 30 and 20; empty -> null', () => {
  const { seriesPeak, seriesAvg } = api();
  assert.equal(seriesPeak([10, 20, 30]), 30);
  assert.equal(seriesAvg([10, 20, 30]), 20);
  assert.equal(seriesPeak([]), null, 'empty: unknown');
  assert.equal(seriesAvg([]), null, 'empty: unknown');
});

// ---------------------------------------------------------------------------
// Data-driven drawing (intents/history.md "The chart contract")
// ---------------------------------------------------------------------------

test('drawLineChart: a known series records one point per sample with y in [0, height], gridline strokes included', () => {
  const { drawLineChart, yScale } = api();
  const W = 100;
  const H = 100;
  const series = [10, 20, 30];
  const ctx = makeRecordingContext();
  drawLineChart(ctx, series, W, H, true);

  const names = ctx.calls.map((c) => c.name);
  assert.equal(names[0], 'clearRect', 'every draw starts with clearRect');

  // Gridlines: 3 horizontal strokes at the quarter heights
  // (the data line's final point also ends at x = W but at y = 0).
  const gridLineTos = ctx.calls.filter(
    (c) => c.name === 'lineTo' && c.args[0] === W && [25, 50, 75].includes(c.args[1])
  );
  assert.equal(gridLineTos.length, 3, `3 gridline lineTos recorded: ${gridLineTos.length}`);
  const strokes = ctx.calls.filter((c) => c.name === 'stroke').length;
  assert.equal(strokes, 4, `3 gridline strokes + 1 data-line stroke: ${strokes}`);

  // The data line: the final path has one moveTo + one lineTo per point.
  const path = lastPath(ctx.calls);
  assert.ok(path, 'a stroked data path exists');
  const pathNames = path.map((c) => c.name);
  assert.deepEqual(pathNames, ['beginPath', 'moveTo', 'lineTo', 'lineTo', 'stroke'],
    `one moveTo + one lineTo per point, then a single stroke: ${pathNames.join(',')}`);

  const scale = yScale(series, H);
  const pts = [path[1], path[2], path[3]].map((c) => c.args);
  assert.deepEqual(pts[0], [0, scale.toY(10)], 'first point at x = 0, scaled y');
  assert.ok(Math.abs(pts[1][0] - 50) < 1e-9, 'points evenly spaced across the width');
  assert.deepEqual(pts[2], [W, 0], 'last point at x = width, v = max -> y = 0');
  for (const [x, y] of pts) {
    assert.ok(x >= 0 && x <= W, `x inside [0, width]: ${x}`);
    assert.ok(y >= 0 && y <= H, `y inside [0, height]: ${y}`);
  }
});

test('drawLineChart: an empty series clears the canvas and strokes nothing', () => {
  const { drawLineChart } = api();
  const ctx = makeRecordingContext();
  drawLineChart(ctx, [], 100, 40, true);
  assert.deepEqual(
    ctx.calls.map((c) => c.name),
    ['clearRect'],
    'no gridlines, no line, no stroke for an empty series'
  );
});

test('drawLineChart: non-finite values are skipped, never drawn, never thrown on', () => {
  const { drawLineChart } = api();
  const ctx = makeRecordingContext();
  assert.doesNotThrow(() => drawLineChart(ctx, [10, NaN, null, 20, Infinity], 100, 50, true));
  const path = lastPath(ctx.calls);
  assert.ok(path, 'a data path exists for the finite samples');
  assert.deepEqual(
    path.map((c) => c.name),
    ['beginPath', 'moveTo', 'lineTo', 'stroke'],
    'only the 2 finite samples are drawn'
  );
});

// ---------------------------------------------------------------------------
// Labels (intents/history.md "Labels")
// ---------------------------------------------------------------------------

test('labels: a series of [10, 20, 30] renders peak 30 and average 20 (and current 30)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    llmvitals.state.history.genTps = [10, 20, 30];
    llmvitals.state.history.activeSlots = [1, 2];
    llmvitals.renderHistory();

    assert.equal(card(page, 'chart-gen-peak'), 'peak: 30', 'peak = max of the buffer, labeled');
    assert.equal(card(page, 'chart-gen-avg'), 'avg: 20', 'average = mean of the buffer, labeled');
    assert.equal(card(page, 'chart-gen-current'), '30', 'current = newest sample');
    assert.equal(card(page, 'chart-slots-peak'), 'peak: 2', 'per-chart peak on the slot count chart, labeled');
    assert.equal(card(page, 'chart-slots-avg'), 'avg: 1.5', 'per-chart average on the slot count chart, labeled');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('labels: an empty buffer renders -- for current, peak, and average, and strokes nothing', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    llmvitals.renderHistory(); // fresh page: both chart buffers empty

    for (const dom of ['gen', 'slots']) {
      for (const kind of ['current', 'peak', 'avg']) {
        const expected = kind === 'current' ? '--' : `${kind}: --`;
        assert.equal(card(page, `chart-${dom}-${kind}`), expected,
          `${dom}/${kind} keeps its label and renders -- when empty`);
      }
    }
    const genCtx = page.document.getElementById('chart-gen-canvas').getContext('2d');
    const slotCtx = page.document.getElementById('chart-slots-canvas').getContext('2d');
    assert.equal(genCtx.calls.filter((c) => c.name === 'stroke').length, 0, 'no stroke on an empty chart');
    assert.equal(slotCtx.calls.filter((c) => c.name === 'stroke').length, 0, 'no stroke on an empty chart');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

// ---------------------------------------------------------------------------
// Sampling through the slots tick (intents/history.md "What is tracked")
// ---------------------------------------------------------------------------

test('sampling: one history point per successful /slots poll; sparklines grow only for active slots', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 0 }),
      activeSlot(1, { nDecoded: 10 }),
      idleSlot(2),
    ]));
    await llmvitals.tickSlots(T0);
    // First active samples: no per-slot rates yet, but the aggregate is
    // known (sum of known rates = 0) and sampled.
    assert.equal(llmvitals.state.history.genTps.length, 1, 'one sample per poll');
    assert.equal(llmvitals.state.history.genTps[0], 0, 'aggregate with two active, no rates yet = 0');
    assert.equal(llmvitals.state.history.activeSlots[0], 2, 'two active slots');
    assert.equal(llmvitals.state.slots[0].tpsHist.length, 0, 'no rate yet -> no sparkline sample');
    assert.equal(llmvitals.state.slots[2].tpsHist.length, 0, 'idle slot buffers never grow');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([
      activeSlot(0, { nDecoded: 20 }), // Δ20/2 s = 10 tok/s
      activeSlot(1, { nDecoded: 50 }), // Δ40/2 s = 20 tok/s
      idleSlot(2),
    ]));
    await llmvitals.tickSlots(T0 + 2000);
    assert.equal(llmvitals.state.history.genTps.length, 2, 'second poll -> second sample');
    assert.ok(Math.abs(llmvitals.state.history.genTps[1] - 30) < 1e-9,
      `aggregate = 10 + 20 = 30: ${llmvitals.state.history.genTps[1]}`);
    assert.ok(Math.abs(llmvitals.state.slots[0].tpsHist[0] - 10) < 1e-9, 'slot 0 sparkline sample ≈ 10');
    assert.ok(Math.abs(llmvitals.state.slots[1].tpsHist[0] - 20) < 1e-9, 'slot 1 sparkline sample ≈ 20');
    assert.equal(llmvitals.state.slots[2].tpsHist.length, 0, 'idle slot still has no sparkline samples');

    // The charts reflect the buffered data.
    assert.equal(card(page, 'chart-gen-current'), '30', 'current label tracks the newest sample');
    assert.ok(page.document.getElementById('spark-slot-0'), 'slot 0 sparkline rendered');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('sampling: a failed /slots poll samples nothing and leaves the buffers untouched', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0);
    const before = llmvitals.state.history.genTps.length;

    page.fetchStub.set(SLOTS_URL, () => Promise.reject(new Error('fetch failed: connection refused')));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(llmvitals.state.history.genTps.length, before, 'failed poll: no sample');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('sparklines: the active -> idle transition resets the buffer so the next task starts fresh', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 0 })]));
    await llmvitals.tickSlots(T0);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 20 })]));
    await llmvitals.tickSlots(T0 + 1000);
    assert.equal(llmvitals.state.slots[0].tpsHist.length, 1, 'one sample from the running task');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await llmvitals.tickSlots(T0 + 2000);
    assert.equal(llmvitals.state.slots[0].tpsHist.length, 0, 'active -> idle resets the sparkline buffer');

    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 5 })]));
    await llmvitals.tickSlots(T0 + 3000);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 25 })]));
    await llmvitals.tickSlots(T0 + 4000);
    assert.equal(llmvitals.state.slots[0].tpsHist.length, 1, 'next task: one fresh sample, no stale data');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('sparklines: buffers respect the 30-sample cap (oldest evicted)', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    // 35 polls, each adding one sparkline sample (Δ10/1 s = 10 tok/s).
    let n = 0;
    for (let i = 0; i < 35; i++) {
      n += 10;
      page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: n })]));
      await llmvitals.tickSlots(T0 + (i + 1) * 1000);
    }
    assert.equal(llmvitals.state.slots[0].tpsHist.length, 30, 'capped at SPARKLINE_CAP');
    assert.ok(Math.abs(llmvitals.state.slots[0].tpsHist[29] - 10) < 1e-9, 'newest sample kept');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});
