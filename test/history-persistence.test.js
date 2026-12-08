'use strict';

// History persistence: pure aggregation core + storage I/O + wiring.
//
// Covers intents/history-persistence.md: the tier table, the
// (server, model) series key, the uniform rollup (partial windows,
// additive vs max fields, empty input -> null, and the
// idempotent-safe two-stage rollup), the retention trim (per-tier
// cutoffs, complete days only, today never kept, input not mutated),
// LRU eviction (series + size caps, oldest lastSeen first, protected
// key survives, ties by manifest position), the counter-reset-safe
// delta, and the I/O + wiring slice (restore + chart seeding on load,
// 1 s samples per successful /slots tick, roll-up/trim/evict at
// persist time, the 15 s throttle, pagehide/visibilitychange flush,
// quota and corruption behavior, model hot-swap, a backward clock
// jump, and the persisted
// request log (intents/request-log.md "Persistence": the last 25
// entries + the sequence counter ride the series payload, restore on
// load, per-series visibility, sequence continuation across reloads).
//
// The pure functions are unit-tested through the window.llmvitals
// surface; the I/O slice is integration-tested against a live jsdom
// page (jsdom provides localStorage natively) with injectable
// timestamps — no test waits for a real tick.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');

// A fixed "now" (ms). Divisible by 1000 so nowSec is exact; the day
// tests derive their boundaries from this timestamp the same way the
// page does (local midnight).
const NOW_MS = 1700000000000;
const NOW_SEC = NOW_MS / 1000;

// Local start of day (ms) — the same local-midnight rule the page
// applies (intents/history-persistence.md "Trim").
function localStartOfDayMs(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function api() {
  const page = createPage({ url: 'http://localhost/' });
  const api = page.window.llmvitals;
  api.stop();
  page.window.close();
  return api;
}

// Values the page creates live in the jsdom window's realm (different
// prototypes from Node's), so deepEqual needs them re-hydrated into the
// Node realm first — a JSON round-trip, as the config tests do.
const inNodeRealm = (v) => JSON.parse(JSON.stringify(v));

// A 1 s sample as a bucket (intents/history-persistence.md):
// gs = g, gc = 1, gm = g, sm = s.
function s1Bucket(t, g, s, { dg = 1, dp = 0, rq = 0 } = {}) {
  return { t, gs: g, gc: 1, gm: g, sm: s, dg, dp, rq };
}

// ---------------------------------------------------------------------------
// Tier table + series key
// ---------------------------------------------------------------------------

test('HIST_TIERS: the exact tier table (window, cap, retention)', () => {
  const { HIST_TIERS, HIST_SERIES_CAP, HIST_SIZE_CAP_BYTES } = api();
  assert.deepEqual(inNodeRealm(HIST_TIERS), {
    s1: { windowMs: 1000, cap: 300 }, // 5 min of 1 s data
    m1: { windowMs: 60000, cap: 55 }, // 55 min of 1 min data
    m5: { windowMs: 300000, cap: 289 }, // 24 h 05 m of 5 min data (keeps a full day for exact day roll-ups)
    day: { windowMs: 86400000, cap: 28 }, // 28 days (complete days)
  }, 'tier table: windowMs/cap per the intent');
  assert.equal(HIST_SERIES_CAP, 25, 'LRU series cap is the named constant 25');
  assert.equal(HIST_SIZE_CAP_BYTES, 3 * 1024 * 1024, 'LRU size cap is 3 MB in bytes');
});

test('histSeriesKey: normalized server URL + model alias, empty model legal, trailing slash stripped', () => {
  const { histSeriesKey } = api();
  assert.equal(
    histSeriesKey('http://localhost:8080', 'qwen3:8b'),
    'http://localhost:8080|qwen3:8b',
    'server and model joined by |'
  );
  assert.equal(
    histSeriesKey('http://localhost:8080', ''),
    'http://localhost:8080|',
    'an empty model alias is legal (key ends with the separator)'
  );
  assert.equal(
    histSeriesKey('http://localhost:8080/', 'qwen3:8b'),
    histSeriesKey('http://localhost:8080', 'qwen3:8b'),
    'a trailing slash on the server URL is stripped defensively'
  );
  assert.equal(
    histSeriesKey('http://a/', 'm'),
    histSeriesKey('http://a', 'm'),
    'the key is stable for the same normalized server + model'
  );
});

// ---------------------------------------------------------------------------
// Uniform rollup (intents/history-persistence.md "The 1 s record and
// uniform rollup")
// ---------------------------------------------------------------------------

test('histRollup: a full minute of 1 s samples rolls up to the expected m1 bucket', () => {
  const { histRollup } = api();
  const minuteStart = 1700000000;
  const buckets = [];
  let expGs = 0, expSm = 0, expDg = 0, expDp = 0, expRq = 0;
  for (let i = 0; i < 60; i++) {
    const g = (i % 7) + 1;
    const s = (i % 2 === 1) ? 2 : 1;
    const dp = (i % 2 === 1) ? 1 : 0;
    const rq = (i === 59) ? 1 : 0;
    buckets.push(s1Bucket(minuteStart + i, g, s, { dp, rq }));
    expGs += g;
    expSm = Math.max(expSm, s);
    expDg += 1;
    expDp += dp;
    expRq += rq;
  }
  const m1 = histRollup(buckets, minuteStart);
  assert.deepEqual(inNodeRealm(m1), {
    t: minuteStart,
    gs: expGs,
    gc: 60,
    gm: 7,
    sm: expSm,
    dg: expDg,
    dp: expDp,
    rq: expRq,
  }, 'additive fields sum, max fields take the max, t is the coarser window start');
});

test('histRollup: a partial window is legal and gc reflects the observed samples only', () => {
  const { histRollup } = api();
  const minuteStart = 1700000000;
  const buckets = [];
  for (let i = 0; i < 40; i++) buckets.push(s1Bucket(minuteStart + i, 10, 1));
  const m1 = histRollup(buckets, minuteStart);
  assert.equal(m1.gc, 40, 'gc = observed samples only (40 of 60)');
  assert.equal(m1.gs, 400, 'gs sums the observed samples');
  assert.equal(m1.gm, 10, 'gm is the observed maximum');
});

test('histRollup: empty input returns null — never a zero-count bucket', () => {
  const { histRollup } = api();
  assert.equal(histRollup([], 1700000000), null, 'no buckets -> null');
});

test('histRollup: idempotent-safe — two-stage (s1->m1->m5) equals direct s1->m5 over a 60-min fixture', () => {
  const { histRollup } = api();
  // 3600 one-second samples, aligned to a 5-minute window boundary.
  const t0 = Math.floor(1700000000 / 300) * 300;
  const samples = [];
  for (let i = 0; i < 3600; i++) {
    const g = (i % 13) + 1;
    const s = (i % 3 === 0) ? 3 : 1;
    const dp = (i % 5 === 0) ? 2 : 0;
    const rq = (i % 7 === 6) ? 1 : 0;
    samples.push(s1Bucket(t0 + i, g, s, { dp, rq }));
  }
  // Path A: roll into minutes, then roll those minutes into 5-min buckets.
  const m1s = [];
  for (let m = 0; m < 60; m++) {
    m1s.push(histRollup(samples.slice(m * 60, (m + 1) * 60), t0 + m * 60));
  }
  const m5TwoStage = [];
  for (let b = 0; b < 12; b++) {
    m5TwoStage.push(histRollup(m1s.slice(b * 5, (b + 1) * 5), t0 + b * 300));
  }
  // Path B: roll the raw samples directly into 5-min buckets.
  const m5Direct = [];
  for (let b = 0; b < 12; b++) {
    m5Direct.push(histRollup(samples.slice(b * 300, (b + 1) * 300), t0 + b * 300));
  }
  assert.deepEqual(inNodeRealm(m5TwoStage), inNodeRealm(m5Direct),
    'rolling s1->m1 then m1->m5 equals rolling the samples directly');
  // Sanity: the fixture is non-trivial (not all zeros).
  assert.ok(m5Direct.every((b) => b.gc === 300 && b.gs > 0), 'fixture has samples in every window');
});

// ---------------------------------------------------------------------------
// Counter-delta clamp (intents/history-persistence.md)
// ---------------------------------------------------------------------------

test('histCounterDelta: next - prev, clamped at 0 on a counter reset (server restart)', () => {
  const { histCounterDelta } = api();
  assert.equal(histCounterDelta(100, 250), 150, 'ordinary delta');
  assert.equal(histCounterDelta(100, 50), 0, 'counter reset (restart) clamps to 0, never negative');
  assert.equal(histCounterDelta(0, 0), 0, 'flat counter');
});

test('histCounterDelta: null (or non-finite) inputs -> null — first sample is safe', () => {
  const { histCounterDelta } = api();
  assert.equal(histCounterDelta(null, 50), null, 'first sample: no previous value');
  assert.equal(histCounterDelta(50, null), null, 'missing current value');
  assert.equal(histCounterDelta(NaN, 50), null, 'non-finite previous is null, never NaN out');
  assert.equal(histCounterDelta(50, Infinity), null, 'non-finite current is null');
});

test('histCounterDelta: a restart mid-window keeps a rollup exact (server-restart fixture)', () => {
  const { histCounterDelta, histRollup } = api();
  // Counter runs 100 -> 130, the server restarts (counter back to 0 ->
  // 20), and the window ends at 20. Only the clamped deltas are summed.
  const buckets = [
    s1Bucket(1700000000, 10, 1, { dg: 100 }), // first sample: no previous counter
    s1Bucket(1700000001, 10, 1, { dg: histCounterDelta(100, 130) }),
    s1Bucket(1700000002, 10, 1, { dg: histCounterDelta(130, 20) }), // restart: clamped to 0
  ];
  assert.equal(histCounterDelta(null, 100), null, 'the first sample has no delta (null)');
  assert.equal(buckets[2].dg, 0, 'the restart sample contributes 0 tokens');
  const m1 = histRollup(buckets, 1700000000);
  assert.equal(m1.dg, 130, 'rollup sums clamped deltas — no negative contribution');
});

// ---------------------------------------------------------------------------
// Trim (intents/history-persistence.md "Trim")
// ---------------------------------------------------------------------------

// A fixture series whose buckets run 3+ hours back in every tier.
function fixtureSeries() {
  const tiers = { s1: [], m1: [], m5: [], day: [] };
  // 400 one-second buckets ending at NOW_SEC (300+ survive the 5-min window).
  for (let i = 399; i >= 0; i--) tiers.s1.push(s1Bucket(NOW_SEC - i, 10, 1));
  // 80 one-minute buckets ending at the minute containing NOW_SEC.
  for (let i = 79; i >= 0; i--) {
    tiers.m1.push({ t: NOW_SEC - i * 60, gs: 600, gc: 60, gm: 30, sm: 2, dg: 600, dp: 0, rq: 2 });
  }
  // 300 five-minute buckets ending at the 5-min window containing NOW_SEC.
  for (let i = 299; i >= 0; i--) {
    tiers.m5.push({ t: NOW_SEC - i * 300, gs: 3000, gc: 300, gm: 40, sm: 2, dg: 3000, dp: 0, rq: 4 });
  }
  // 35 complete days (yesterday .. 35 days ago) + a bucket for today.
  const sodSec = Math.floor(localStartOfDayMs(NOW_MS) / 1000);
  for (let k = 35; k >= 1; k--) {
    tiers.day.push({ t: sodSec - k * 86400, gs: 864000, gc: 8640, gm: 50, sm: 2, dg: 86400, dp: 0, rq: 24 });
  }
  tiers.day.push({ t: sodSec, gs: 1000, gc: 100, gm: 50, sm: 2, dg: 100, dp: 0, rq: 1 }); // today
  return {
    server: 'http://localhost:8080',
    model: 'qwen3:8b',
    lastSeen: NOW_MS,
    tiers,
  };
}

test('histTrim: a 3-hour-old fixture keeps at most 300 s1, 55 m1, 289 m5, 28 day buckets', () => {
  const { HIST_TIERS, histTrim } = api();
  const series = fixtureSeries();
  const trimmed = histTrim(series, NOW_MS);
  for (const key of ['s1', 'm1', 'm5', 'day']) {
    assert.ok(
      trimmed.tiers[key].length <= HIST_TIERS[key].cap,
      `${key}: ${trimmed.tiers[key].length} buckets <= cap ${HIST_TIERS[key].cap}`
    );
  }
});

test('histTrim: buckets older than each tier retention are dropped', () => {
  const { histTrim } = api();
  const trimmed = histTrim(fixtureSeries(), NOW_MS);

  // s1: the oldest survivor is exactly 5 minutes (cap seconds) back,
  // floored to the window — anything older is gone.
  const s1Cutoff = NOW_SEC - (300 - 1);
  assert.ok(trimmed.tiers.s1.every((b) => b.t >= s1Cutoff), 's1: nothing older than the 5-min window survives');
  assert.ok(trimmed.tiers.s1.some((b) => b.t >= NOW_SEC - 299), 's1: recent buckets survive');

  // m5 (24 h 05 m retention): a 24 h-old bucket is at the exactness
  // boundary (the day-roll-up guarantee) and is kept; a 25 h-old
  // bucket is outside the retention; a 22.5 h-old one is inside it.
  const old = { t: NOW_SEC - 25 * 3600, gs: 1, gc: 1, gm: 1, sm: 1, dg: 1, dp: 0, rq: 0 };
  const boundary = { t: NOW_SEC - 24 * 3600, gs: 1, gc: 1, gm: 1, sm: 1, dg: 1, dp: 0, rq: 0 };
  const recent = { t: NOW_SEC - 22 * 3600, gs: 1, gc: 1, gm: 1, sm: 1, dg: 1, dp: 0, rq: 0 };
  const m5Trim = histTrim({ tiers: { m5: [old, boundary, recent] } }, NOW_MS);
  assert.equal(m5Trim.tiers.m5.length, 2, 'two of the three m5 buckets survive');
  assert.equal(m5Trim.tiers.m5[0].t, boundary.t, 'the 24 h-old boundary bucket is kept (day-roll-up exactness)');
  assert.equal(m5Trim.tiers.m5[1].t, recent.t, 'the 22.5 h-old bucket is the newest survivor');
});

test('histTrim: the day tier keeps complete days only — today is never kept, 35 days collapse to 27', () => {
  const { histTrim } = api();
  const sodMs = localStartOfDayMs(NOW_MS);
  const trimmed = histTrim(fixtureSeries(), NOW_MS);
  assert.ok(
    trimmed.tiers.day.every((b) => b.t * 1000 < sodMs),
    'no bucket for today survives the trim (today is synthesized at render time)'
  );
  assert.equal(trimmed.tiers.day.length, 27, '27 complete days survive (cap 28 leaves room for the synthesized today)');
  const oldest = Math.min(...trimmed.tiers.day.map((b) => b.t));
  assert.equal(oldest, Math.floor(sodMs / 1000) - 27 * 86400, 'the oldest survivor is exactly 27 days before today');
});

test('histTrim: never mutates the input and passes the other payload fields through', () => {
  const { histTrim } = api();
  const series = fixtureSeries();
  series.log = [{ seq: 1 }];
  series.lastSeq = 1;
  const snapshot = JSON.parse(JSON.stringify(series));
  const trimmed = histTrim(series, NOW_MS);
  assert.deepEqual(inNodeRealm(series), snapshot, 'the input series is untouched');
  assert.notEqual(trimmed, series, 'a new series object is returned');
  assert.notEqual(trimmed.tiers.s1, series.tiers.s1, 'new tier arrays are returned');
  assert.equal(trimmed.server, series.server, 'server passes through');
  assert.equal(trimmed.model, series.model, 'model passes through');
  assert.equal(trimmed.lastSeen, series.lastSeen, 'lastSeen passes through');
  assert.deepEqual(trimmed.log, series.log, 'log passes through once added');
  assert.equal(trimmed.lastSeq, series.lastSeq, 'lastSeq passes through once added');
});

// ---------------------------------------------------------------------------
// LRU eviction (intents/history-persistence.md "LRU eviction")
// ---------------------------------------------------------------------------

// A manifest of n series with strictly increasing lastSeen (s0 oldest,
// s{n-1} newest) and uniform payload sizes.
function fixtureManifest(n, sizeBytes) {
  const manifest = [];
  const sizes = {};
  for (let i = 0; i < n; i++) {
    manifest.push({ id: `s${i}`, server: 'http://localhost:8080', model: `m${i}`, lastSeen: 1700000000000 + i * 60000 });
    sizes[`s${i}`] = sizeBytes;
  }
  return { manifest, sizes };
}

test('histEvict: a 30-series / 6 MB manifest evicts oldest-first until BOTH the 25-series and 3 MB caps hold', () => {
  const { histEvict } = api();
  const KB = 1024;
  const { manifest, sizes } = fixtureManifest(30, 200 * KB); // 30 series, 6 MB total
  const protectKey = 's29'; // the newest series — the active one
  const toDelete = histEvict(manifest, sizes, protectKey);
  // 25 x 200 KB = 5 MB is still over 3 MB, so the size cap is
  // binding: 15 series (3 MB -) survive.
  assert.equal(toDelete.length, 15, '15 series evicted (15 x 200 KB = 3.07 MB <= 3 MB)');
  assert.deepEqual(inNodeRealm(toDelete), ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 's12', 's13', 's14'],
    'oldest lastSeen first');
  assert.ok(!toDelete.includes(protectKey), 'the protected (active) series is never evicted');
  const remaining = 30 - toDelete.length;
  assert.ok(remaining <= 25, 'the series cap holds');
  assert.ok(remaining * 200 * KB <= 3 * 1024 * 1024, 'the size cap holds');
});

test('histEvict: with tiny payloads only the 25-series cap is binding', () => {
  const { histEvict } = api();
  const KB = 1024;
  const { manifest, sizes } = fixtureManifest(30, 1 * KB); // 30 KB total
  const toDelete = histEvict(manifest, sizes, 's29');
  assert.deepEqual(inNodeRealm(toDelete), ['s0', 's1', 's2', 's3', 's4'], 'exactly 5 evicted to reach 25 series');
});

test('histEvict: the protected key survives even when it is the oldest series', () => {
  const { histEvict } = api();
  const KB = 1024;
  const { manifest, sizes } = fixtureManifest(30, 1 * KB);
  const toDelete = histEvict(manifest, sizes, 's0'); // protect the OLDEST
  assert.ok(!toDelete.includes('s0'), 'the protected series survives despite the oldest lastSeen');
  assert.deepEqual(inNodeRealm(toDelete), ['s1', 's2', 's3', 's4', 's5'], 'the next-oldest series are evicted instead');
});

test('histEvict: stops when only the protected series remains, even if a cap is still exceeded', () => {
  const { histEvict } = api();
  const MB = 1024 * 1024;
  const manifest = [
    { id: 'a', server: 'http://a', model: '', lastSeen: 1 },
    { id: 'p', server: 'http://a', model: 'm', lastSeen: 2 },
  ];
  const toDelete = histEvict(manifest, { a: 10 * MB, p: 10 * MB }, 'p');
  assert.deepEqual(inNodeRealm(toDelete), ['a'], 'only the unprotected series is evicted');
});

test('histEvict: lastSeen ties break by manifest position (earlier entry first)', () => {
  const { histEvict } = api();
  const manifest = [
    { id: 'x0', server: 'http://a', model: 'a', lastSeen: 1700000000000 },
    { id: 'x1', server: 'http://a', model: 'b', lastSeen: 1700000000000 },
    { id: 'x2', server: 'http://a', model: 'c', lastSeen: 1700000000000 },
  ];
  const sizes = { x0: 1024, x1: 1024, x2: 1024 };
  const toDelete = histEvict(manifest, sizes, null, 2); // series cap 2
  assert.deepEqual(inNodeRealm(toDelete), ['x0'], 'the earliest manifest entry goes first on a tie');
});

test('histEvict: an empty or under-cap manifest evicts nothing', () => {
  const { histEvict } = api();
  assert.deepEqual(inNodeRealm(histEvict([], {}, null)), [], 'empty manifest');
  const { manifest, sizes } = fixtureManifest(20, 100 * 1024);
  assert.deepEqual(inNodeRealm(histEvict(manifest, sizes, 's19')), [], '20 series / 2 MB is under both caps');
});

// ---------------------------------------------------------------------------
// I/O + wiring (intents/history-persistence.md "I/O and wiring")
// ---------------------------------------------------------------------------
//
// The storage slice is driven through the live page: identity via
// llmvitals.tickProps(), samples via llmvitals.tickMetrics(now) +
// llmvitals.tickSlots(now) with injectable timestamps, and the final
// persist via llmvitals.flushHist(now). Seeded storage comes from
// createPage({ storage }); the persisted JSON is read back from
// localStorage. jsdom provides localStorage natively — no stub.

const BASE = 'http://localhost:8080'; // the default config.server
const PROPS_URL = `${BASE}/props`;
const METRICS_URL = `${BASE}/metrics`;
const SLOTS_URL = `${BASE}/slots`;

const INDEX_KEY = 'llmvitals.hist.index'; // the manifest (asserted against the page's)
const idFor = (model) => `${BASE}|${model}`; // histSeriesKey(BASE, model)
const seriesKeyFor = (model) => `llmvitals.hist.${idFor(model)}`;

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
  Object.entries(m).map(([name, value]) => `${name} ${value}`).join('\n') + '\n';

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

const propsWith = (model) => ({
  model_alias: model,
  model_path: `/models/${model}.gguf`,
  total_slots: 2,
  build_info: { version: 'b9999-mock', backend: 'CPU' },
});

// A 1 s record as persisted (unified bucket shape: gc = 1, gs = gm = g,
// sm = s — intents/history-persistence.md "I/O and wiring").
const s1Record = (t, g, s, { dg = 0, dp = 0, rq = 0 } = {}) =>
  ({ t, gs: g, gc: 1, gm: g, sm: s, dg, dp, rq });

// A series payload in the persisted shape.
const seriesPayload = (model, s1, lastSeen = Date.now()) => ({
  server: BASE,
  model,
  lastSeen,
  tiers: { s1, m1: [], m5: [], day: [] },
  log: [],
  lastSeq: 0,
});

const manifestEntry = (model, lastSeen = Date.now()) => ({
  id: idFor(model),
  server: BASE,
  model,
  lastSeen,
});

async function withPage(options, fn) {
  const page = createPage(options);
  try {
    await fn(page);
  } finally {
    if (page.window.llmvitals) page.window.llmvitals.stop();
    page.window.close();
  }
}

// Count setItem calls on a live page (the persist-write spy). jsdom's
// Storage is a Proxy: assigning `storage.setItem = fn` stores a string
// entry named "setItem" instead of shadowing the method, so the tests
// replace the window's `localStorage` with a plain-object shim (an own
// property on window shadows the prototype accessor). The shim starts
// as a copy of the real storage's entries.
function spyStorage(page, opts = {}) {
  const real = page.window.localStorage;
  const data = {};
  for (let i = 0; i < real.length; i++) {
    const k = real.key(i);
    if (k !== null) data[k] = real.getItem(k);
  }
  const counts = {};
  const calls = [];
  Object.defineProperty(page.window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
      setItem: (k, v) => {
        calls.push(k);
        counts[k] = (counts[k] || 0) + 1;
        if (opts.throwOnSet) throw new Error('QuotaExceededError');
        data[k] = String(v);
      },
      removeItem: (k) => { delete data[k]; },
      clear: () => { for (const k of Object.keys(data)) delete data[k]; },
      key: (i) => Object.keys(data)[i] ?? null,
      get length() { return Object.keys(data).length; },
    },
  });
  return { counts, calls };
}

// Drive one /metrics + /slots poll pair at timestamp t: a steady 30
// tok/s workload (the gauge reads 30; slot 0 decodes at the same rate).
async function drivePoll(page, t, { pred, prompt, nDecoded }) {
  page.fetchStub.set(METRICS_URL, () =>
    textResponse(metricsDoc({
      'llamacpp:predicted_tokens_seconds': 30,
      'llamacpp:tokens_predicted_total': pred,
      'llamacpp:prompt_tokens_total': prompt,
    })));
  page.fetchStub.set(SLOTS_URL, () =>
    jsonResponse([activeSlot(0, { nDecoded }), idleSlot(1)]));
  const api = page.window.llmvitals;
  await api.tickMetrics(t);
  await api.tickSlots(t);
}

// ---------------------------------------------------------------------------
// Storage layout + restore on load
// ---------------------------------------------------------------------------

test('I/O: the exposed storage keys match the documented layout', async () => {
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    assert.equal(api.HIST_INDEX_KEY, INDEX_KEY, 'the manifest key is llmvitals.hist.index');
    assert.equal(api.histSeriesStorageKey(idFor('m')), seriesKeyFor('m'), 'the series key is llmvitals.hist.<id>');
    assert.equal(api.HIST_PERSIST_INTERVAL_MS, 15000, 'the persist throttle is 15 s');
    assert.equal(api.histSeriesKey(BASE, 'mock-model'), idFor('mock-model'), 'the id is histSeriesKey(server, model)');
  });
});

test('restore on load: both chart buffers are seeded from the last <= 90 s1 samples of the current series', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const s1 = [];
  for (let i = 0; i < 95; i++) s1.push(s1Record(nowSec - (95 - 1 - i), i + 1, i % 2 ? 2 : 1, { dg: 10 }));
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model')]),
    [seriesKeyFor('mock-model')]: JSON.stringify(seriesPayload('mock-model', s1)),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(api.state.hist.series.key, idFor('mock-model'), 'the matching series is active');
    assert.equal(api.state.hist.series.dirty, true, 'a stored series is marked dirty (its first persist re-rolls it)');
    // The last 90 of the 95 samples: gs 6..95, the sm pattern with them.
    const expGen = [];
    const expSlots = [];
    for (let i = 5; i < 95; i++) {
      expGen.push(i + 1);
      expSlots.push(i % 2 ? 2 : 1);
    }
    assert.deepEqual(inNodeRealm(api.state.history.genTps), expGen, 'the gen chart is seeded from gs (last 90)');
    assert.deepEqual(inNodeRealm(api.state.history.activeSlots), expSlots, 'the slot chart is seeded from sm (last 90)');
    assert.equal(page.errors.length, 0);
  });
});

test('restore on load: a series with no s1 leaves the chart buffers empty (fresh session chart)', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = seriesPayload('mock-model', []);
  payload.tiers.m1 = [{ t: nowSec - 60, gs: 1800, gc: 60, gm: 30, sm: 1, dg: 1800, dp: 0, rq: 1 }];
  await withPage({
    url: 'http://localhost/',
    storage: { [seriesKeyFor('mock-model')]: JSON.stringify(payload) },
  }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.deepEqual(inNodeRealm(api.state.history.genTps), [], 'no s1 -> the gen buffer stays empty');
    assert.deepEqual(inNodeRealm(api.state.history.activeSlots), [], 'no s1 -> the slot buffer stays empty');
    assert.equal(page.errors.length, 0);
  });
});

test('no stored series: a fresh series starts; the first sample persists immediately and creates the manifest entry', async () => {
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    const series = api.state.hist.series;
    assert.equal(series.key, idFor('mock-model'));
    assert.deepEqual(inNodeRealm(series.tiers), { s1: [], m1: [], m5: [], day: [] }, 'fresh: empty tiers');
    assert.equal(series.dirty, false, 'a fresh (unstored) series is not dirty until a sample lands');
    assert.equal(api.state.hist.lastPersistMs, null, 'no persist yet');

    await drivePoll(page, T0, { pred: 100, prompt: 500, nDecoded: 0 });
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.server, BASE);
    assert.equal(stored.model, 'mock-model');
    assert.equal(stored.tiers.s1.length, 1, 'the first sample is persisted (the first persist is immediate)');
    const rec = stored.tiers.s1[0];
    assert.equal(rec.t, Math.floor(T0 / 1000));
    assert.equal(rec.gs, 0, 'an active slot without a rate yet contributes 0 (the gauge is suppressed while any slot is active — the session-chart rule)');
    assert.equal(rec.dg, 0, 'the first sample has a null delta -> stored as 0 (skipped)');
    assert.equal(rec.sm, 1);
    assert.equal(rec.rq, 0);
    assert.deepEqual(stored.log, []);
    assert.equal(stored.lastSeq, 0, 'a fresh series persists an empty log and a zeroed sequence');
    const index = JSON.parse(page.window.localStorage.getItem(INDEX_KEY));
    assert.deepEqual(index, [manifestEntry('mock-model', T0)], 'the manifest entry is created with the newest-sample timestamp');
    assert.equal(api.state.hist.lastPersistMs, T0, 'the throttle clock advances to the tick timestamp');
    assert.equal(api.state.hist.series.dirty, false, 'clean after the persist');
  });
});

// ---------------------------------------------------------------------------
// The 25 h integration simulation
// ---------------------------------------------------------------------------

test('25 h simulation: s1 rolls to m1 and m5, the day bucket appears only after the calendar day ends, tier caps hold in the persisted JSON', async () => {
  // Start 20 min before local midnight; the simulation spans 25 h, so
  // the first calendar day ends 20 min in and the second one 24 h 20
  // min in. Phase 1 uses the 1 s cadence the s1 roll-up requires; the
  // long tail uses 1-min steps (partial windows are legal — gc counts
  // observed samples only).
  const T0 = new Date(2023, 10, 14, 23, 40, 0, 0).getTime();
  const END = T0 + 25 * 3600 * 1000; // Nov 16 00:40 local (25 h later)
  const sodSec = Math.floor(localStartOfDayMs(T0) / 1000); // local Nov 14 midnight

  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    // Stop the page's real-time intervals: this simulation takes >1 s of
    // wall time, and an interval tick would poll with Date.now() (not the
    // injected timestamps) and clobber the persisted state.
    api.stop();

    // 30 tok/s: +30 gen tokens per second, +1000 prompt tokens per minute.
    const pollAt = (i) =>
      drivePoll(page, T0 + i * 1000, {
        pred: i * 30,
        prompt: 5000 + Math.floor(i / 60) * 1000,
        nDecoded: i * 30,
      });

    // Phase 1: 20 min at 1 s cadence (23:40:00 .. 23:59:59).
    for (let i = 0; i < 1200; i++) await pollAt(i);

    const stored = () =>
      JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));

    // Mid-simulation (the last persist ran at 23:59:45, before midnight).
    // Open windows are rolled too (re-rolled at every persist), so the
    // tiers hold 19 complete + 1 open minute and 3 complete + 1 open
    // 5-min window.
    const mid = stored();
    assert.equal(mid.tiers.m1.length, 20, '19 complete minutes (23:40..23:58) plus the open 23:59 minute');
    assert.equal(mid.tiers.m1[0].gc, 60, 'each m1 bucket is a full 60-sample roll-up');
    assert.equal(mid.tiers.m1[0].gs, 1770, 'the first sample has no slot rate yet (contributes 0)');
    assert.ok(
      mid.tiers.m1.slice(1, 19).every((b) => b.gc === 60 && b.gs === 1800 && b.gm === 30 && b.sm === 1),
      'each complete m1 bucket is a full 60-sample roll-up'
    );
    const openMin = mid.tiers.m1[19];
    assert.equal(openMin.t, Math.floor(new Date(2023, 10, 14, 23, 59, 0).getTime() / 1000), 'the open minute is 23:59');
    assert.equal(openMin.gc, 46, 'the open minute holds the 46 samples so far');
    assert.equal(mid.tiers.m5.length, 4, '3 complete 5-min windows plus the open 23:55-00:00 window');
    assert.equal(mid.tiers.m5[0].gc, 300);
    assert.equal(mid.tiers.m5[0].gs, 8970, 'the first 5-min window includes the rate-less first sample');
    assert.ok(
      mid.tiers.m5.slice(1, 3).every((b) => b.gc === 300 && b.gs === 9000 && b.gm === 30),
      'each complete m5 bucket rolls 300 one-second samples'
    );
    assert.equal(mid.tiers.m5[3].gc, 286, 'the open 5-min window holds 4 x 60 + 46 samples');
    assert.deepEqual(mid.tiers.day, [], 'no day bucket before the calendar day ends');
    assert.equal(mid.tiers.s1.length, 300, 's1 keeps its full 5-min retention (300 one-second samples)');

    // Phase 2: the 24 h 20 m tail at 1-min steps (Nov 15 00:00:00 ..
    // Nov 16 00:40:00).
    for (let i = 1200; i <= 90000; i += 60) await pollAt(i);
    api.flushHist(END); // final persist guard (the last tick already persisted)

    const end = stored();
    // Two complete-day buckets: the simulation spans 25 h (Nov 14
    // 23:40 -> Nov 16 00:40), so both Nov 14 (20 min of data) and the
    // full Nov 15 have ended; the open Nov 16 day is not persisted
    // (the day trim keeps complete days only).
    assert.equal(end.tiers.day.length, 2, 'one complete day bucket per ended calendar day');
    const day14 = end.tiers.day[0];
    assert.equal(day14.t, sodSec, 'the first day bucket is Nov 14 (local midnight)');
    assert.equal(day14.gc, 1200, 'all 1200 one-second samples of the day');
    assert.equal(day14.gs, 35970, '1199 x 30 — the first sample has no slot rate yet (contributes 0)');
    assert.equal(day14.gm, 30);
    assert.equal(day14.sm, 1);
    assert.equal(day14.dg, 35970, 'the first sample\'s null delta contributes 0 (1199 x 30)');
    assert.equal(day14.dp, 19000, '19 minute-boundary prompt increments x 1000');
    assert.equal(day14.rq, 0, 'no completions (slot 0 stays active)');
    const day15 = end.tiers.day[1];
    assert.equal(day15.t, sodSec + 86400, 'the second day bucket is Nov 15');
    // The full day's roll-up is EXACT: the 24 h 05 m m5 retention keeps
    // the day's first window (00:00) until 00:05, so the first
    // post-midnight persist (at 00:00, well inside the 15 s throttle
    // margin) re-rolls the day bucket from ALL 288 of the day's m5
    // windows (5 one-minute-step samples each) — exact totals, no
    // undercount (intents/history-persistence.md "Trim", day-bucket
    // exactness; the cap is 289, not 288, for exactly this reason).
    assert.equal(day15.gc, 1440, 'all 288 5-min windows x 5 one-minute-step samples (exact)');
    assert.equal(day15.gs, 43200, '1440 x 30 tok/s');
    assert.equal(day15.gm, 30);
    assert.equal(day15.sm, 1);
    assert.equal(day15.dg, 1439 * 1800 + 30, 'the phase-boundary sample (i=1200) carries the 30-token delta; the other 1439 carry 1800 each');
    assert.equal(day15.dp, 1440 * 1000, 'each 1-min-step sample carries a 1000-token prompt delta');
    assert.equal(day15.rq, 0);
    // Tier caps hold in the persisted JSON (288 complete m5 windows
    // and 1440 complete m1 minutes exist at END; retention keeps
    // 288 complete (Nov 15 00:40 .. Nov 16 00:35) + the open Nov 16
    // 00:40-45 window in m5 and 54 complete + the open Nov 16 00:40
    // minute in m1 — the caps themselves).
    assert.equal(end.tiers.m5.length, 289, 'm5 at its 289 cap (Nov 15 00:40 .. Nov 16 00:35 + open 00:40-45)');
    assert.equal(end.tiers.m1.length, 55, 'm1 at its 55 cap (Nov 15 22:46 .. Nov 16 00:39 + open 00:40)');
    assert.equal(end.tiers.s1.length, 5, 'the 1-min-step samples inside the 5-min s1 retention');
    assert.equal(end.tiers.s1[0].t, Math.floor(END / 1000) - 240, 'the oldest retained sample is 4 min old');
    assert.ok(end.tiers.m1.every((b) => b.gc === 1), 'the 1-min-step tail: one observed sample per minute window');
    assert.equal(end.lastSeen, END, 'lastSeen is the newest sample');
    const index = JSON.parse(page.window.localStorage.getItem(INDEX_KEY));
    assert.deepEqual(index, [manifestEntry('mock-model', END)], 'the manifest entry tracks the newest sample');
    assert.equal(page.errors.length, 0, 'no page errors across the 2681 poll pairs');
  });
});

// ---------------------------------------------------------------------------
// Throttle + flush triggers
// ---------------------------------------------------------------------------

test('persist is throttled to <= 1 write / 15 s: 15 ticks produce at most 2 series writes; the +15 s tick writes the second', async () => {
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    const spy = spyStorage(page);
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    for (let i = 0; i < 15; i++) {
      await drivePoll(page, T0 + i * 1000, { pred: 10 * i, prompt: 0, nDecoded: 10 * i });
    }
    const key = seriesKeyFor('mock-model');
    const after15 = spy.counts[key] || 0;
    assert.ok(after15 >= 1 && after15 <= 2, `15 one-second ticks produce at most 2 series writes (got ${after15})`);
    await drivePoll(page, T0 + 15000, { pred: 150, prompt: 0, nDecoded: 150 });
    assert.equal(spy.counts[key], after15 + 1, 'the tick at +15 s triggers exactly one more write');
    assert.equal(api.state.hist.lastPersistMs, T0 + 15000, 'the throttle clock is the tick timestamp');
  });
});

test('pagehide (and visibilitychange -> hidden) flush a dirty series even inside the throttle window', async () => {
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    const spy = spyStorage(page);
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    await drivePoll(page, T0, { pred: 10, prompt: 0, nDecoded: 0 });
    await drivePoll(page, T0 + 5000, { pred: 20, prompt: 0, nDecoded: 10 });
    const key = seriesKeyFor('mock-model');
    assert.equal(spy.counts[key] || 0, 1, 'the first persist is immediate; the +5 s tick is inside the throttle window');
    page.window.dispatchEvent(new page.window.Event('pagehide'));
    assert.equal(spy.counts[key], 2, 'pagehide flushes the dirty series inside the window');
    let stored = JSON.parse(page.window.localStorage.getItem(key));
    assert.equal(stored.tiers.s1.length, 2, 'both samples are persisted');

    // And the visibilitychange -> hidden trigger.
    await drivePoll(page, T0 + 6000, { pred: 30, prompt: 0, nDecoded: 20 });
    assert.equal(spy.counts[key], 2, 'one more sample, still inside the window');
    Object.defineProperty(page.document, 'visibilityState', { value: 'hidden', configurable: true });
    page.document.dispatchEvent(new page.window.Event('visibilitychange'));
    assert.equal(spy.counts[key], 3, 'visibilitychange -> hidden flushes too');
    stored = JSON.parse(page.window.localStorage.getItem(key));
    assert.equal(stored.tiers.s1.length, 3, 'the third sample is persisted');
  });
});

// ---------------------------------------------------------------------------
// Counter deltas into buckets
// ---------------------------------------------------------------------------

test('counter restart: tokens_predicted_total 10000 -> 5 yields dg = 0 (never negative); the first sample\'s null delta is skipped', async () => {
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    const metricsAt = (pred) => {
      page.fetchStub.set(METRICS_URL, () =>
        textResponse(metricsDoc({
          'llamacpp:predicted_tokens_seconds': 30,
          'llamacpp:tokens_predicted_total': pred,
          'llamacpp:prompt_tokens_total': 500,
        })));
    };
    const slotsAt = (nDecoded) => {
      page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded }), idleSlot(1)]));
    };
    // First metrics tick: no previous counter -> null deltas.
    metricsAt(10000);
    await api.tickMetrics(T0);
    assert.deepEqual(inNodeRealm(api.state.histDeltas), { gen: null, prompt: null }, 'null until the first delta');
    slotsAt(0);
    await api.tickSlots(T0);
    assert.deepEqual(inNodeRealm(api.state.histDeltas), { gen: null, prompt: null }, 'the deltas are consumed once (reset to null)');

    // Second tick: +50 gen tokens.
    metricsAt(10050);
    await api.tickMetrics(T0 + 1000);
    assert.equal(api.state.histDeltas.gen, 50, 'the per-poll delta is computed in /metrics');
    slotsAt(30);
    await api.tickSlots(T0 + 1000);

    // Third tick: the counter restarted (10050 -> 5).
    metricsAt(5);
    await api.tickMetrics(T0 + 2000);
    assert.equal(api.state.histDeltas.gen, 0, 'a dropped counter clamps to 0, never negative');
    slotsAt(60);
    await api.tickSlots(T0 + 2000);

    const s1 = api.state.hist.series.tiers.s1;
    assert.equal(s1.length, 3, 'one 1 s sample per observed gen rate');
    assert.deepEqual(inNodeRealm(s1.map((b) => b.dg)), [0, 50, 0], 'null and clamped deltas: the bucket skips, never negative');
    assert.ok(s1.every((b) => b.dg >= 0 && b.dp >= 0), 'no negative delta is ever stored');

    api.flushHist(T0 + 2000);
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    // The s1 tier keeps all 3 samples (5-min retention) and is the
    // authoritative source here; the m1 tier may hold a rolled copy of
    // the same samples (projection, not consumption), so totals are
    // asserted on s1 only.
    assert.equal(stored.tiers.s1.length, 3, 'all 3 samples are persisted in s1');
    const totalDg = stored.tiers.s1.reduce((a, b) => a + b.dg, 0);
    assert.equal(totalDg, 50, 'the persisted deltas sum to the true 50 (clamped, never negative)');
  });
});

test('rq is counted per transition: completions while the session request log is at its cap of 25 still record rq = 1', async () => {
  // Slot 1 generates at a steady 30 tok/s on every tick (so a sample
  // is written even on the ticks where slot 0 completes); slot 0
  // completes 26 times (active -> idle). The session request log caps
  // at REQUEST_LOG_CAP = 25 entries, so from the 26th completion on
  // the log length stops growing — the completion count must come
  // from the transitions themselves, not from a log length diff.
  const T0 = new Date(2023, 10, 14, 12, 0, 0, 0).getTime();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();

    const poll = (t, slots) => {
      const i = Math.round((t - T0) / 1000);
      page.fetchStub.set(METRICS_URL, () =>
        textResponse(metricsDoc({
          'llamacpp:predicted_tokens_seconds': 30,
          'llamacpp:tokens_predicted_total': 30 * i,
          'llamacpp:prompt_tokens_total': 5000,
        })));
      page.fetchStub.set(SLOTS_URL, () => jsonResponse(slots));
      return api.tickMetrics(t).then(() => api.tickSlots(t));
    };

    // Tick 0: slot 1 starts generating (no live rate yet -> gs = 0).
    await poll(T0, [idleSlot(0), activeSlot(1, { nDecoded: 0 })]);
    // 26 completions: each is an active tick (slot 0 — its first
    // active sample, so no live rate of its own) followed by the
    // idle tick that detects the completion while slot 1 keeps
    // generating (slot 1 decodes at 30 tok/s throughout).
    for (let c = 1; c <= 26; c++) {
      const activeTick = 1 + 2 * (c - 1);
      const completionTick = activeTick + 1;
      await poll(T0 + activeTick * 1000,
        [activeSlot(0, { nDecoded: 1 }), activeSlot(1, { nDecoded: 30 * activeTick })]);
      await poll(T0 + completionTick * 1000,
        [idleSlot(0), activeSlot(1, { nDecoded: 30 * completionTick })]);
    }
    api.flushHist(T0 + 53 * 1000);

    assert.equal(api.state.requestLog.length, 25, 'the session log is at its 25-entry cap');
    const s1 = api.state.hist.series.tiers.s1;
    assert.equal(s1.length, 53, 'one sample per tick (slot 1 keeps the rate observed)');
    const rq = s1.map((b) => b.rq);
    assert.equal(rq[0], 0, 'tick 0: no completion');
    for (let c = 1; c <= 26; c++) {
      const activeTick = 1 + 2 * (c - 1);
      assert.equal(rq[activeTick], 0, `completion ${c}: the active tick has no completion`);
      assert.equal(rq[activeTick + 1], 1, `completion ${c} records rq = 1 in that tick's sample`);
    }
    assert.equal(s1.reduce((a, b) => a + b.rq, 0), 26, 'all 26 completions are counted');
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.tiers.s1.length, 53, 'all samples survive the 5-min s1 retention');
    assert.equal(stored.tiers.s1[52].rq, 1, 'the 26th completion (log already at cap) persists rq = 1');
  });
});

// ---------------------------------------------------------------------------
// Failure behavior
// ---------------------------------------------------------------------------

test('backward clock jump across local midnight: the day that is no longer complete is dropped, future-dated samples survive the trim, no crash', async () => {
  // The clock is at T0 (day D+1, 00:30 local) when the
  // stored series holds day D as a persisted complete day. The clock
  // then jumps back 30 min to T1 (day D, 23:30 local): D is "today"
  // again, and only complete days persist. A backward jump moves the
  // fine-tier trim cutoff backwards with now, so the pre-jump sample
  // (now future-dated) is kept — the day tier's "before local
  // midnight" upper bound is the rule that drops the day-D bucket.
  const at2330 = new Date(NOW_MS);
  at2330.setHours(23, 30, 0, 0);
  const T1 = at2330.getTime(); // day D, 23:30 local
  const T0 = T1 + 30 * 60 * 1000;
  const sodD = localStartOfDayMs(T1);
  assert.ok(localStartOfDayMs(T0) > sodD, 'precondition: T0 is on the day after T1 (no DST transition between them)');
  const payload = seriesPayload('mock-model', [], T0);
  payload.tiers.day = [{ t: sodD / 1000, gs: 54000, gc: 86400, gm: 40, sm: 1, dg: 27000, dp: 0, rq: 12 }];
  await withPage({ url: 'http://localhost/', storage: { [seriesKeyFor('mock-model')]: JSON.stringify(payload) } }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    await drivePoll(page, T0, { pred: 100, prompt: 500, nDecoded: 0 });
    let stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.tiers.day.length, 1, 'day D persists while the clock is on D+1 (a complete day)');
    // The clock jumps back 30 min across local midnight to D 23:30.
    await drivePoll(page, T1, { pred: 120, prompt: 520, nDecoded: 0 });
    api.flushHist(T1);
    stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.tiers.day.length, 0, 'the day-D bucket is dropped: D is not complete at the jumped-back time');
    assert.equal(stored.tiers.s1.length, 2, 'both samples survive: the pre-jump sample is future-dated, and the trim drops only old buckets');
    assert.equal(stored.tiers.s1[0].t, Math.floor(T0 / 1000), 'the pre-jump sample is kept (future-dated)');
    assert.equal(stored.tiers.s1[1].t, Math.floor(T1 / 1000), 'the post-jump sample is the newest');
    assert.equal(page.errors.length, 0, 'no crash across the jump');
  });
});

test('storage that throws (quota/private mode): no crash, charts keep updating, no further setItem after the first failure', async () => {
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    // A storage that throws on every write (quota / private mode).
    const spy = spyStorage(page, { throwOnSet: true });
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    await drivePoll(page, T0, { pred: 10, prompt: 0, nDecoded: 0 });
    assert.equal(page.errors.length, 0, 'a storage that throws never surfaces a page error');
    assert.equal(api.state.hist.persistDisabled, true, 'the failed persist disables further attempts for the session');
    assert.ok(spy.calls.length >= 1, 'the first persist was attempted');
    const afterFirst = spy.calls.length;
    await drivePoll(page, T0 + 1000, { pred: 20, prompt: 0, nDecoded: 10 });
    assert.equal(spy.calls.length, afterFirst, 'no further setItem attempts after the first failure');
    assert.equal(api.state.history.genTps.length, 2, 'the charts keep updating from memory');
    assert.equal(api.state.hist.series.tiers.s1.length, 2, 'the in-memory series keeps accumulating');
  });
});

test('corrupted storage: bad JSON and wrong-shape payloads are dropped without crashing; a fresh series starts and overwrites them', async () => {
  const T0 = Date.now();
  // (a) bad JSON
  await withPage({
    url: 'http://localhost/',
    storage: {
      [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model')]),
      [seriesKeyFor('mock-model')]: '{not json',
    },
  }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(page.errors.length, 0, 'a bad-JSON payload never crashes the page');
    assert.deepEqual(inNodeRealm(api.state.hist.series.tiers), { s1: [], m1: [], m5: [], day: [] }, 'the corrupted payload is dropped -> fresh series');
    await drivePoll(page, T0, { pred: 10, prompt: 0, nDecoded: 0 });
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.tiers.s1.length, 1, 'the next persist overwrites the corrupted payload');
    assert.equal(stored.server, BASE);
    assert.equal(stored.model, 'mock-model');
  });

  // (b) valid JSON, wrong shape (no tiers)
  await withPage({
    url: 'http://localhost/',
    storage: { [seriesKeyFor('mock-model')]: JSON.stringify({ server: BASE, model: 'mock-model', lastSeen: T0 }) },
  }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(page.errors.length, 0);
    assert.deepEqual(inNodeRealm(api.state.hist.series.tiers.s1), [], 'a wrong-shape payload is dropped -> fresh series');
  });

  // (c) a bad-JSON manifest is treated as empty; the series still loads
  await withPage({
    url: 'http://localhost/',
    storage: {
      [INDEX_KEY]: 'not json',
      [seriesKeyFor('mock-model')]: JSON.stringify(
        seriesPayload('mock-model', [s1Record(Math.floor(Date.now() / 1000), 25, 1)])
      ),
    },
  }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(page.errors.length, 0);
    assert.deepEqual(inNodeRealm(api.state.history.genTps), [25], 'the valid series still seeds the charts');
    await drivePoll(page, T0, { pred: 10, prompt: 0, nDecoded: 0 });
    const index = JSON.parse(page.window.localStorage.getItem(INDEX_KEY));
    assert.equal(index.length, 1, 'the manifest is recreated');
    assert.equal(index[0].id, idFor('mock-model'));
  });
});

// ---------------------------------------------------------------------------
// Model hot-swap
// ---------------------------------------------------------------------------

test('model hot-swap: the outgoing series is flushed, the incoming one is loaded and seeded, both stay in the manifest', async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const mkSeries = (model, gs) => {
    // Newest sample is nowSec (it always survives the wall-clock trim).
    const s1 = gs.map((g, i) => s1Record(nowSec - (gs.length - 1 - i), g, 1));
    return seriesPayload(model, s1, nowMs);
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('m-a', nowMs), manifestEntry('m-b', nowMs)]),
    [seriesKeyFor('m-a')]: JSON.stringify(mkSeries('m-a', [10, 20, 30])),
    [seriesKeyFor('m-b')]: JSON.stringify(mkSeries('m-b', [40, 50])),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('m-a')));
    await api.tickProps();
    assert.equal(api.state.hist.series.key, idFor('m-a'), 'the first identity loads series A');
    assert.deepEqual(inNodeRealm(api.state.history.genTps), [10, 20, 30], 'A seeds the gen chart');
    assert.deepEqual(inNodeRealm(api.state.history.activeSlots), [1, 1, 1], 'A seeds the slot chart');

    // The server hot-swaps to model B.
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('m-b')));
    await api.tickProps();
    assert.equal(api.state.hist.series.key, idFor('m-b'), 'the hot-swap switches the active series');
    assert.deepEqual(inNodeRealm(api.state.history.genTps), [40, 50], 'B seeds the charts');

    // The outgoing series was finalized (flushed): all 3 samples are
    // persisted in s1 (they are seconds old; the roll-up projects them
    // into m1 in addition, never instead).
    const storedA = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('m-a')));
    assert.equal(storedA.tiers.s1.length, 3, 'A\'s samples are all persisted in s1');

    // Both series are in the manifest.
    const index = JSON.parse(page.window.localStorage.getItem(INDEX_KEY));
    assert.deepEqual(index.map((e) => e.id).sort(), [idFor('m-a'), idFor('m-b')].sort(), 'both series remain in the manifest');
    assert.equal(page.errors.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Request log persistence (intents/request-log.md "Persistence")
// ---------------------------------------------------------------------------

// A completed-request log entry in the persisted shape (the live
// entry shape, oldest -> newest in the payload).
const logEntry = (seq, t, { tokens = 10 } = {}) => ({
  seq,
  time: t,
  slot: 0,
  tokens,
  durationSec: 2,
  genTps: 5,
  promptTps: null,
});

test('log persistence: 26 completions persist the last 25 entries (oldest -> newest) and lastSeq past the cap', async () => {
  // Slot 0 completes 26 times (active -> idle); slot 1 generates at a
  // steady 30 tok/s so a sample (and a persist opportunity) lands on
  // every tick. The final flush forces the persist.
  const T0 = new Date(2023, 10, 14, 12, 0, 0, 0).getTime();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    const poll = (t, slots) => {
      const i = Math.round((t - T0) / 1000);
      page.fetchStub.set(METRICS_URL, () =>
        textResponse(metricsDoc({
          'llamacpp:predicted_tokens_seconds': 30,
          'llamacpp:tokens_predicted_total': 30 * i,
          'llamacpp:prompt_tokens_total': 5000,
        })));
      page.fetchStub.set(SLOTS_URL, () => jsonResponse(slots));
      return api.tickMetrics(t).then(() => api.tickSlots(t));
    };

    await poll(T0, [idleSlot(0), activeSlot(1, { nDecoded: 0 })]);
    for (let c = 1; c <= 26; c++) {
      const activeTick = 1 + 2 * (c - 1);
      const completionTick = activeTick + 1;
      await poll(T0 + activeTick * 1000,
        [activeSlot(0, { nDecoded: 1 }), activeSlot(1, { nDecoded: 30 * activeTick })]);
      await poll(T0 + completionTick * 1000,
        [idleSlot(0), activeSlot(1, { nDecoded: 30 * completionTick })]);
    }
    api.flushHist(T0 + 53 * 1000);

    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.log.length, 25, 'the persisted log holds the last 25 entries');
    assert.deepEqual(
      stored.log.map((e) => e.seq),
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
      'oldest -> newest; entry 1 was evicted'
    );
    assert.equal(stored.lastSeq, 26, 'the sequence counter persists past the cap');
    const oldest = stored.log[0];
    assert.equal(oldest.slot, 0, 'the entry shape is the live entry shape (slot)');
    assert.equal(oldest.tokens, 1, 'the entry shape is the live entry shape (tokens)');
    assert.equal(page.errors.length, 0);
  });
});

test('log restore: a fresh load restores the persisted log (newest-first, stable row ids) and continues lastSeq', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const mkEntry = (seq) => logEntry(seq, (nowSec - 30 + seq) * 1000, { tokens: seq * 10 });
  const payload = seriesPayload('mock-model', []);
  payload.log = [mkEntry(1), mkEntry(2), mkEntry(3)];
  payload.lastSeq = 3;
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model')]),
    [seriesKeyFor('mock-model')]: JSON.stringify(payload),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();

    // Restored into the session state (oldest -> newest) and the
    // rendered table (newest first, stable row ids from the persisted
    // seq).
    const log = api.state.requestLog;
    assert.equal(log.length, 3, 'the persisted log is restored');
    assert.deepEqual(inNodeRealm(log.map((e) => e.seq)), [1, 2, 3], 'restored oldest -> newest');
    assert.equal(api.state.logSeq, 3, 'the sequence counter is restored');
    const rows = [...page.document.querySelectorAll('#request-log-body tr')];
    assert.deepEqual(rows.map((tr) => tr.id), ['log-row-3', 'log-row-2', 'log-row-1'], 'newest-first, ids from the persisted seq');
    assert.deepEqual(rows.map((tr) => tr.children[2].textContent), ['30', '20', '10'], 'the tokens column matches the persisted entries');

    // A new completion continues the sequence (no duplicate, no gap).
    const T0 = Date.now();
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([activeSlot(0, { nDecoded: 5 })]));
    await api.tickSlots(T0);
    page.fetchStub.set(SLOTS_URL, () => jsonResponse([idleSlot(0)]));
    await api.tickSlots(T0 + 1000);
    assert.equal(api.state.requestLog.length, 4, 'the new entry is appended');
    assert.equal(api.state.requestLog[3].seq, 4, 'the new entry continues lastSeq (4, not 1)');
    assert.equal(api.state.logSeq, 4);

    api.flushHist(T0 + 2000);
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.lastSeq, 4, 'the continued sequence is persisted');
    assert.deepEqual(stored.log.map((e) => e.seq), [1, 2, 3, 4], 'the persisted log holds restored + new entries');
    assert.equal(page.errors.length, 0);
  });
});

test('log persistence: the log is per series — a model hot-swap shows only the incoming series\' entries', async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const mkSeries = (model, seqs, lastSeq) => {
    const p = seriesPayload(model, [s1Record(nowSec, 10, 1)], nowMs);
    p.log = seqs.map((seq) => logEntry(seq, (nowSec - 50 + seq) * 1000, { tokens: seq }));
    p.lastSeq = lastSeq;
    return p;
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('m-a', nowMs), manifestEntry('m-b', nowMs)]),
    [seriesKeyFor('m-a')]: JSON.stringify(mkSeries('m-a', [1, 2], 2)),
    [seriesKeyFor('m-b')]: JSON.stringify(mkSeries('m-b', [1], 1)),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('m-a')));
    await api.tickProps();
    assert.deepEqual(inNodeRealm(api.state.requestLog.map((e) => e.seq)), [1, 2], 'series A restores its own log');
    assert.equal(api.state.logSeq, 2, 'series A has its own counter');

    // The server hot-swaps to model B.
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('m-b')));
    await api.tickProps();
    assert.deepEqual(inNodeRealm(api.state.requestLog.map((e) => e.seq)), [1], 'series B shows only B\'s entries');
    assert.equal(api.state.logSeq, 1, 'B restores its own counter (not A\'s)');

    // The hot-swap flush wrote A\'s payload with A\'s log intact.
    const storedA = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('m-a')));
    assert.deepEqual(storedA.log.map((e) => e.seq), [1, 2], 'A\'s persisted log is untouched by the switch');
    assert.equal(storedA.lastSeq, 2);
    assert.equal(page.errors.length, 0);
  });
});

test('log restore: a payload with more than 25 entries restores only the last 25, and the persisted log never exceeds the cap', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const entries = [];
  for (let seq = 1; seq <= 30; seq++) {
    entries.push(logEntry(seq, (nowSec - 60 + seq) * 1000, { tokens: seq }));
  }
  const payload = seriesPayload('mock-model', []);
  payload.log = entries;
  payload.lastSeq = 30;
  await withPage({
    url: 'http://localhost/',
    storage: { [seriesKeyFor('mock-model')]: JSON.stringify(payload) },
  }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(api.state.requestLog.length, 25, 'only the last 25 entries are restored');
    assert.deepEqual(
      inNodeRealm(api.state.requestLog.map((e) => e.seq)),
      Array.from({ length: 25 }, (_, i) => i + 6),
      'entries 6..30 (oldest -> newest); the five oldest were dropped'
    );
    assert.equal(api.state.logSeq, 30, 'lastSeq still reflects the true counter');

    api.flushHist();
    const stored = JSON.parse(page.window.localStorage.getItem(seriesKeyFor('mock-model')));
    assert.equal(stored.log.length, 25, 'the persisted log never holds more than 25 entries');
    assert.equal(stored.lastSeq, 30);
    assert.equal(page.errors.length, 0);
  });
});

test('log persistence: a completion with no sample marks the series dirty, so a flush inside the throttle window writes the log', async () => {
  // No /metrics ticks: the gauge stays null, so a tick with no active
  // slot observes no gen rate and writes no sample — the completion
  // itself is what marks the series dirty.
  const T0 = Date.now();
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    const spy = spyStorage(page);
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    const slotsAt = (slots) => { page.fetchStub.set(SLOTS_URL, () => jsonResponse(slots)); };

    // T0: slot 0 starts (active, no rate yet -> a suppressed sample,
    // gs 0; the first persist is immediate).
    slotsAt([activeSlot(0, { nDecoded: 0 })]);
    await api.tickSlots(T0);
    const key = seriesKeyFor('mock-model');
    assert.equal(spy.counts[key] || 0, 1, 'the first persist is immediate');

    // T0+16 s: still active, a live rate now (a sample; outside the
    // throttle window, so the second persist runs and cleans the
    // series).
    slotsAt([activeSlot(0, { nDecoded: 80 })]);
    await api.tickSlots(T0 + 16000);
    assert.equal(spy.counts[key], 2, 'the +16 s sample persists (outside the 15 s window)');
    assert.equal(api.state.hist.series.dirty, false, 'clean after the second persist');

    // T0+18 s: the completion. No active slot and no gauge -> no
    // sample; the new log entry alone marks the series dirty. Inside
    // the throttle window, so no throttled persist runs.
    slotsAt([idleSlot(0)]);
    await api.tickSlots(T0 + 18000);
    assert.equal(api.state.requestLog.length, 1, 'the completion is in the session log');
    assert.equal(spy.counts[key], 2, 'the throttle blocks the persist inside the window');
    assert.equal(api.state.hist.series.dirty, true, 'a new entry marks the series dirty (no sample needed)');

    // pagehide flushes even inside the window: the log is persisted.
    page.window.dispatchEvent(new page.window.Event('pagehide'));
    assert.equal(spy.counts[key], 3, 'pagehide flushes the dirty series');
    const stored = JSON.parse(page.window.localStorage.getItem(key));
    assert.equal(stored.log.length, 1, 'the log entry is persisted');
    assert.equal(stored.log[0].seq, 1, 'the entry\'s seq is persisted');
    assert.equal(stored.lastSeq, 1, 'lastSeq is persisted with the entry');
    assert.equal(page.errors.length, 0);
  });
});

// ---------------------------------------------------------------------------
// UI: 24 h summary + 4-week daily table
// (intents/history-persistence.md "UI (24 h + 4 weeks)")
// ---------------------------------------------------------------------------
//
// The views are computed from the stored tiers. The roll-up is a
// projection (a sample sits in s1 AND its m1/m5 buckets while the finer
// tiers retain it), so each bucket must be counted exactly once — in
// the finest tier that retains it. The fixtures below model a real
// stored series: m5 holds its full retention (24 h 05 m), m1 its
// retention (55 min), s1 its retention (5 min) — all three consistent,
// all at a uniform 20 tok/s workload.

const W_MS = 1700000000000; // the same fixed "now" as the rest of the file
const W_SEC = W_MS / 1000;
const DAY_MS = 86400000;

// 1 min / 5 min buckets at a uniform 20 tok/s: gs = 20 x samples,
// dg = 20 x window-seconds, one request per bucket.
const m1b = (t) => ({ t, gs: 1200, gc: 60, gm: 20, sm: 1, dg: 1200, dp: 0, rq: 1 });
const m5b = (t) => ({ t, gs: 6000, gc: 300, gm: 20, sm: 1, dg: 6000, dp: 0, rq: 5 });
const s1b = (t, { g = 20, dg = 20, rq = 0 } = {}) => ({ t, gs: g, gc: 1, gm: g, sm: 1, dg, dp: 0, rq });

// The consistent fine tiers at W_MS: s1 the last 5 min, m1 the last
// 55 min, m5 the full 24 h 05 m retention — the shape of a real
// stored series (projection: the finer tiers' samples are contained
// in the m5 buckets too).
function consistentTiers() {
  const s1 = [];
  for (let i = 300; i > 0; i--) s1.push(s1b(W_SEC - i));
  const m1 = [];
  for (let k = 0; k < 55; k++) m1.push(m1b(W_SEC - 3300 + 60 * k));
  const m5 = [];
  for (let k = 0; k < 289; k++) m5.push(m5b(W_SEC - 86700 + 300 * k));
  return { s1, m1, m5, day: [] };
}

test('histWindowStats: consistent tiers spanning the 24 h boundary -> exact totals (each bucket counted once)', () => {
  const { histWindowStats } = api();
  const r = histWindowStats(consistentTiers(), W_MS - DAY_MS, W_MS);
  // Partition of [now - 24 h, now): m5 [now-24h, now-55min) = 277
  // buckets (the one ending exactly at now-24h is outside), m1
  // [now-55min, now-5min) = 50 buckets (the five inside s1 retention
  // are held by s1), s1 [now-5min, now) = 300 buckets. 86,400 s at
  // 20 tok/s = 1,728,000 tokens.
  assert.equal(r.any, true, 'the window has data');
  assert.equal(r.dg, 277 * 6000 + 50 * 1200 + 300 * 20, 'tokens = Sum dg over the partition (1,728,000)');
  assert.equal(r.rq, 277 * 5 + 50, 'requests = Sum rq (1,435)');
  assert.equal(r.gc, 277 * 300 + 50 * 60 + 300, 'gc = 86,400 observed samples');
  assert.equal(r.gs, 1728000, 'gs = 20 x gc (uniform workload)');
  assert.equal(r.gm, 20, 'peak = max gm');
});

test('histWindowStats: a sample present in s1 AND its m1 bucket counts once (projection, no double count)', () => {
  const { histWindowStats } = api();
  const s1 = [];
  for (let i = 300; i > 0; i--) s1.push(s1b(W_SEC - i));
  // m1 holds the same last 5 minutes as s1 (as a real series does).
  const m1 = [];
  for (let k = 0; k < 5; k++) m1.push(m1b(W_SEC - 300 + 60 * k));
  const r = histWindowStats({ s1, m1, m5: [], day: [] }, W_MS - DAY_MS, W_MS);
  assert.equal(r.dg, 300 * 20, 'the m1 copy of the s1 samples is not added again (3,000, not 6,000)');
  assert.equal(r.gc, 300, 'gc counts the s1 samples once');
});

test('histWindowStats: the coarser bucket straddling the finer cutoff is dropped from the coarser tier', () => {
  const { histWindowStats } = api();
  // s1 retention cutoff at W_MS is W_MS - 299 s. The m1 bucket ending
  // at W_MS - 240 s straddles it: its in-s1 part is counted from s1,
  // the bucket itself is not counted from m1.
  const s1 = [];
  for (let i = 300; i > 0; i--) s1.push(s1b(W_SEC - i));
  const m1 = [m1b(W_SEC - 300)]; // [now-5min, now-4min): straddles the cutoff
  const r = histWindowStats({ s1, m1, m5: [], day: [] }, W_MS - DAY_MS, W_MS);
  assert.equal(r.dg, 300 * 20, 'only the s1 buckets count (3,000)');
  assert.equal(r.gc, 300, 'gc = 300, the straddling m1 bucket is not counted');
});

test('histWindowStats: an empty window (nothing overlaps) -> any = false, all zeros', () => {
  const { histWindowStats } = api();
  // A single m5 bucket ending exactly at now - 24 h: stored (inside
  // m5 retention) but outside the window.
  const tiers = { s1: [], m1: [], m5: [m5b(W_SEC - 86700)], day: [] };
  const r = histWindowStats(tiers, W_MS - DAY_MS, W_MS);
  assert.equal(r.any, false, 'no bucket overlaps the window');
  assert.equal(r.dg, 0);
  assert.equal(r.rq, 0);
  assert.equal(r.gc, 0);
  assert.equal(r.gm, null, 'peak is unknown (null), never 0');
});

test('histWindowStats: a partial bucket at the window edge counts whole (no proration)', () => {
  const { histWindowStats } = api();
  // One m5 bucket starting 100 s before the window start (inside m5
  // retention): 4 min of its 5 min are inside the window. It counts
  // whole.
  const tiers = { s1: [], m1: [], m5: [m5b(W_SEC - 86500)], day: [] };
  const r = histWindowStats(tiers, W_MS - DAY_MS, W_MS);
  assert.equal(r.any, true);
  assert.equal(r.dg, 6000, 'the whole bucket counts (6,000, not a prorated 4,800)');
});

test('histWindowStats: malformed buckets are skipped (bad t, missing fields)', () => {
  const { histWindowStats } = api();
  const tiers = {
    s1: [{ t: 'nope' }, { gs: 5, gc: 1 }, null, s1b(W_SEC - 10, { g: 10, dg: 10 })],
    m1: [], m5: [], day: [],
  };
  const r = histWindowStats(tiers, W_MS - DAY_MS, W_MS);
  assert.equal(r.any, true, 'the good bucket still counts');
  assert.equal(r.dg, 10, 'only the well-formed bucket contributes');
  assert.equal(r.gc, 1);
});

test('histWindowStats: no tiers at all (no series) -> any = false, no throw', () => {
  const { histWindowStats } = api();
  const r = histWindowStats(null, W_MS - DAY_MS, W_MS);
  assert.equal(r.any, false);
  assert.equal(r.gm, null);
});

// ---------------------------------------------------------------------------
// Daily table rows (intents/history-persistence.md "UI (24 h + 4 weeks)")
// ---------------------------------------------------------------------------

const dayStartMs = localStartOfDayMs(W_MS);
const dayStartSec = dayStartMs / 1000;

// A complete-day bucket: 20 tok/s average, 500 tokens, 7 requests.
const dayb = (t) => ({ t, gs: 200, gc: 10, gm: 20, sm: 1, dg: 500, dp: 0, rq: 7 });

// The local YYYY-MM-DD key the rows (and their DOM ids) use.
function localDateKeyOf(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${dd}`;
}

test('histDailyRows: today synthesized from the fine tiers + complete days newest first, gaps omitted', () => {
  const { histDailyRows } = api();
  const tiers = { s1: [], m1: [], m5: [], day: [] };
  // today: only s1 data (300 s at 10 tok/s, 2 requests)
  for (let i = 300; i > 0; i--) tiers.s1.push(s1b(W_SEC - i, { g: 10, dg: 10, rq: i === 10 || i === 20 ? 1 : 0 }));
  // 27 complete days, newest (k=1) first; k=5 and k=10 had no data.
  for (let k = 1; k <= 27; k++) {
    if (k === 5 || k === 10) continue;
    tiers.day.push(dayb(dayStartSec - k * 86400));
  }
  const rows = histDailyRows(tiers, W_MS);
  assert.equal(rows.length, 26, '25 complete days + today (gaps omitted, not zero-filled)');
  assert.equal(rows[0].date, new Date(W_MS).toLocaleDateString(), 'today is on top, local date label');
  assert.equal(rows[0].dateKey, localDateKeyOf(W_MS), 'today row keyed by local date');
  assert.equal(rows[0].avg, 10, 'today avg from today\'s fine tiers');
  assert.equal(rows[0].tokens, 3000, 'today tokens = Sum dg of today\'s buckets');
  assert.equal(rows[0].requests, 2, 'today requests = Sum rq');
  assert.equal(rows[1].dateKey, localDateKeyOf(dayStartMs - DAY_MS), 'then yesterday');
  assert.equal(rows[25].dateKey, localDateKeyOf(dayStartMs - 27 * DAY_MS), 'newest-first order down to the oldest');
  assert.ok(!rows.some((row) => row.dateKey === localDateKeyOf(dayStartMs - 5 * DAY_MS)), 'the gap day is absent');
  for (let i = 1; i < rows.length; i++) {
    assert.equal(rows[i].avg, 20, 'complete-day rows carry the day bucket\'s average');
    assert.equal(rows[i].tokens, 500);
    assert.equal(rows[i].requests, 7);
  }
});

test('histDailyRows: 28 stored days -> only the newest 27 render (28 rows max with today)', () => {
  const { histDailyRows } = api();
  const tiers = { s1: [], m1: [], m5: [], day: [] };
  for (let k = 1; k <= 28; k++) tiers.day.push(dayb(dayStartSec - k * 86400));
  const rows = histDailyRows(tiers, W_MS);
  assert.equal(rows.length, 27, 'the 28th-oldest stored day is not shown (no today data)');
  assert.equal(rows[rows.length - 1].dateKey, localDateKeyOf(dayStartMs - 27 * DAY_MS));
});

test('histDailyRows: no data at all -> no rows (the table renders its placeholder)', () => {
  const { histDailyRows } = api();
  assert.deepEqual(inNodeRealm(histDailyRows({ s1: [], m1: [], m5: [], day: [] }, W_MS)), []);
  assert.deepEqual(inNodeRealm(histDailyRows(null, W_MS)), []);
});

test('histDailyRows: today with no fine-tier data has no today row', () => {
  const { histDailyRows } = api();
  const tiers = { s1: [], m1: [], m5: [], day: [dayb(dayStartSec - 86400)] };
  const rows = histDailyRows(tiers, W_MS);
  assert.equal(rows.length, 1, 'only the complete day renders');
  assert.equal(rows[0].dateKey, localDateKeyOf(dayStartMs - DAY_MS));
});

// ---------------------------------------------------------------------------
// UI rendering (intents/history-persistence.md "UI (24 h + 4 weeks)")
// ---------------------------------------------------------------------------
//
// Driven against a live jsdom page: storage is seeded with createPage,
// identity via tickProps (the restore adopts the series), and the
// render is driven directly with an injectable timestamp
// (renderPersistedHistory(nowMs)) — plus one end-to-end update through
// real tickSlots sampling.

test('UI render: the 24 h summary from seeded consistent tiers (the page\'s formatting)', async () => {
  const payload = {
    server: BASE, model: 'mock-model', lastSeen: W_MS,
    tiers: consistentTiers(), log: [], lastSeq: 0,
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model', W_MS)]),
    [seriesKeyFor('mock-model')]: JSON.stringify(payload),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    assert.equal(api.state.hist.series.key, idFor('mock-model'), 'the series is adopted');
    api.renderPersistedHistory(W_MS);
    const doc = page.window.document;
    assert.equal(doc.getElementById('hist-24h-tokens').textContent, '1728000', 'tokens = formatValue(1,728,000)');
    assert.equal(doc.getElementById('hist-24h-avg').textContent, '20 tok/s', 'avg = formatValue(20) + " tok/s"');
    assert.equal(doc.getElementById('hist-24h-requests').textContent, '1435', 'requests = formatValue(1,435)');
    assert.equal(doc.getElementById('hist-24h-peak').textContent, '20 tok/s', 'peak = formatValue(20) + " tok/s"');
    assert.equal(page.errors.length, 0);
  });
});

test('UI render: an empty 24 h window renders -- for every field, labels stay visible', async () => {
  // Only a stored m5 bucket ending exactly at now - 24 h: inside m5
  // retention, outside the window (the realistic "idle for a day"
  // series). No day data either.
  const payload = {
    server: BASE, model: 'mock-model', lastSeen: W_MS,
    tiers: { s1: [], m1: [], m5: [m5b(W_SEC - 86700)], day: [] },
    log: [], lastSeq: 0,
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model', W_MS)]),
    [seriesKeyFor('mock-model')]: JSON.stringify(payload),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    api.renderPersistedHistory(W_MS);
    const doc = page.window.document;
    for (const id of ['hist-24h-tokens', 'hist-24h-avg', 'hist-24h-requests', 'hist-24h-peak']) {
      assert.equal(doc.getElementById(id).textContent, '--', id + ' renders -- (never NaN/0/stale)');
    }
    const labels = doc.querySelectorAll('#hist-24h .card-label');
    assert.equal(labels.length, 4, 'the four summary cards exist');
    for (const label of labels) {
      assert.ok(label.textContent.trim().length > 0, 'labels stay visible in the empty state');
    }
    assert.equal(page.errors.length, 0);
  });
});

test('UI render: the 4-week table shows today synthesized + complete days, gaps omitted, newest first', async () => {
  const tiers = { s1: [], m1: [], m5: [], day: [] };
  for (let i = 300; i > 0; i--) tiers.s1.push(s1b(W_SEC - i, { g: 10, dg: 10, rq: i === 10 || i === 20 ? 1 : 0 }));
  for (let k = 1; k <= 27; k++) {
    if (k === 5 || k === 10) continue;
    tiers.day.push(dayb(dayStartSec - k * 86400));
  }
  const payload = {
    server: BASE, model: 'mock-model', lastSeen: W_MS,
    tiers, log: [], lastSeq: 0,
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model', W_MS)]),
    [seriesKeyFor('mock-model')]: JSON.stringify(payload),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    api.renderPersistedHistory(W_MS);
    const doc = page.window.document;
    const rows = doc.querySelectorAll('#hist-weeks-body tr');
    assert.equal(rows.length, 26, '25 complete days + today');
    const cells = (row) => [...row.cells].map((c) => c.textContent);
    assert.equal(rows[0].id, 'hist-day-' + localDateKeyOf(W_MS), 'today on top, stable id');
    assert.deepEqual(cells(rows[0]), [
      new Date(W_MS).toLocaleDateString(), '10 tok/s', '3000', '2',
    ], 'today row: local date, avg, tokens, requests');
    assert.equal(rows[1].id, 'hist-day-' + localDateKeyOf(dayStartMs - DAY_MS), 'then yesterday');
    assert.deepEqual(cells(rows[1]), [
      new Date(dayStartMs - DAY_MS).toLocaleDateString(), '20 tok/s', '500', '7',
    ], 'complete-day row from the day bucket');
    assert.ok(!doc.querySelector('#hist-day-' + localDateKeyOf(dayStartMs - 5 * DAY_MS)), 'the gap day has no row');
    assert.equal(doc.querySelector('#hist-weeks-empty'), null, 'no placeholder while rows render');
    assert.equal(page.errors.length, 0);
  });
});

test('UI render: no data at all -> -- summary and the single -- placeholder row, no errors', async () => {
  await withPage({ url: 'http://localhost/' }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps(); // fresh series
    api.renderPersistedHistory(W_MS);
    const doc = page.window.document;
    for (const id of ['hist-24h-tokens', 'hist-24h-avg', 'hist-24h-requests', 'hist-24h-peak']) {
      assert.equal(doc.getElementById(id).textContent, '--', id + ' renders --');
    }
    const rows = doc.querySelectorAll('#hist-weeks-body tr');
    assert.equal(rows.length, 1, 'a single placeholder row');
    assert.equal(rows[0].id, 'hist-weeks-empty');
    assert.equal(rows[0].cells.length, 1, 'one cell spanning the columns');
    assert.equal(rows[0].cells[0].colSpan, 4);
    assert.equal(rows[0].cells[0].textContent, '--');
    assert.equal(page.errors.length, 0);
  });
});

test('UI render: the 24 h summary updates after a new sample is recorded (end-to-end through tickSlots)', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  // One stored 1 s sample: 100 generated tokens.
  const s1 = [s1b(nowSec - 10, { g: 30, dg: 100 })];
  const payload = {
    server: BASE, model: 'mock-model', lastSeen: nowSec * 1000,
    tiers: { s1, m1: [], m5: [], day: [] }, log: [], lastSeq: 0,
  };
  const storage = {
    [INDEX_KEY]: JSON.stringify([manifestEntry('mock-model', nowSec * 1000)]),
    [seriesKeyFor('mock-model')]: JSON.stringify(payload),
  };
  await withPage({ url: 'http://localhost/', storage }, async (page) => {
    const api = page.window.llmvitals;
    page.fetchStub.set(PROPS_URL, () => jsonResponse(propsWith('mock-model')));
    await api.tickProps();
    const tokens = page.window.document.getElementById('hist-24h-tokens');
    assert.equal(tokens.textContent, '100', 'the seeded sample renders (100)');
    // First poll: establishes the metrics baseline (no delta yet); an
    // active slot without a rate stores a 0-rate sample with dg 0.
    const t1 = nowSec * 1000 + 5000;
    await drivePoll(page, t1, { pred: 1000, prompt: 500, nDecoded: 0 });
    assert.equal(tokens.textContent, '100', 'the baseline sample adds no tokens');
    // Second poll one second later: +100 predicted tokens (the counter
    // delta) and a live 30 tok/s rate. tickSlots renders with the tick
    // timestamp — the total must move.
    await drivePoll(page, t1 + 1000, { pred: 1100, prompt: 600, nDecoded: 30 });
    assert.equal(tokens.textContent, '200', 'the new sample\'s 100 tokens are in the 24 h total');
    assert.equal(page.errors.length, 0);
  });
});

test('UI layout: the new views sit in the history section after the charts, use the collapsing card grid, and add no canvas', () => {
  const page = createPage({ url: 'http://localhost/' });
  try {
    const doc = page.window.document;
    const section = doc.querySelector('section.history');
    const kids = [...section.children].map((el) => el.id || el.className || el.tagName);
    assert.deepEqual(kids, [
      'H2', 'cards charts', 'hist-24h', 'hist-weeks', 'sparkline-list',
    ], 'summary line and table after the chart grid, before the sparklines');
    assert.ok(doc.getElementById('hist-24h').classList.contains('cards'),
      'the summary line is the generic card grid (it collapses to one column at <= 719 px like every other card grid)');
    assert.equal(doc.getElementById('hist-24h').getAttribute('aria-label'), 'last 24 hours');
    assert.equal(doc.getElementById('hist-weeks').getAttribute('aria-label'), 'last 4 weeks');
    assert.equal(doc.querySelectorAll('#hist-24h canvas, #hist-weeks canvas').length, 0, 'no new canvas elements');
    const table = doc.getElementById('hist-weeks-table');
    assert.ok(table && table.closest('#hist-weeks'), 'the table lives inside the weeks container');
    assert.equal(doc.getElementById('hist-weeks-body').tagName, 'TBODY', 'stable tbody id for the rows');
  } finally {
    if (page.window.llmvitals) page.window.llmvitals.stop();
    page.window.close();
  }
});
