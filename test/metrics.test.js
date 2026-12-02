'use strict';

// Metrics: Prometheus parser + server metric cards.
//
// Covers intents/metrics.md: the tolerant Prometheus parser (comment
// lines skipped, unknown names not hard-failed, garbage lines never
// throw), counter-reset-safe rate math (negative deltas clamp to 0),
// and the server metric cards (gen/prompt tok/s gauges, busy slots +
// queued, totals + tokens/min, decode calls), including the "busy
// slots" labeling rule.
//
// Pure functions (parser, rate math) are unit-tested through the
// window.llmvitals surface; card behavior is driven through
// llmvitals.tickMetrics(now) with injectable timestamps — no test
// waits for a real 1000 ms tick (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const METRICS_URL = `${BASE}/metrics`;

const textResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  text: () => Promise.resolve(body),
});

// A full /metrics document: every gauge and counter, some series
// with labels, interleaved with # HELP / # TYPE comment lines.
const SAMPLE_METRICS = [
  '# HELP llamacpp_predicted_tokens_seconds Generation throughput, tok/s (smoothed)',
  '# TYPE llamacpp_predicted_tokens_seconds gauge',
  'llamacpp:predicted_tokens_seconds 42.5',
  '# TYPE llamacpp:prompt_tokens_seconds gauge',
  'llamacpp:prompt_tokens_seconds 100.25',
  'llamacpp:requests_processing 1',
  'llamacpp:requests_deferred 2',
  'llamacpp:n_busy_slots_per_decode 0.5',
  'llamacpp:tokens_predicted_total 1000',
  'llamacpp:tokens_predicted_seconds_total 20',
  'llamacpp:prompt_tokens_total 5000',
  'llamacpp:prompt_tokens_cached_total 250',
  'llamacpp:prompt_seconds_total 3',
  'llamacpp:n_decode_total 100',
  'llamacpp:n_tokens_max 4096',
  'llamacpp:spec_decode_num_draft_tokens_total 0',
  'llamacpp:spec_decode_num_accepted_tokens_total 0',
  'llamacpp:spec_decode_num_drafts_total 0',
  'llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position=0} 7',
].join('\n') + '\n';

// Serialize a metric-name -> number map as Prometheus text (no
// comments).
const metricsDoc = (m) =>
  Object.entries(m)
    .map(([name, value]) => `${name} ${value}`)
    .join('\n') + '\n';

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

// The parser returns an object created in the jsdom realm; JSON
// round-trip it so deepStrictEqual can compare against Node-realm
// literals (realm prototypes differ, values are identical).
const asPlain = (v) => JSON.parse(JSON.stringify(v));

/**
 * Grab the page's pure functions (parser, rate math) from a throwaway
 * page. The functions are pure — no DOM or server access — so a single
 * jsdom realm suffices for the whole unit-test section.
 */
function pureFns() {
  const page = createPage({ url: 'http://localhost/' });
  const api = page.window.llmvitals;
  const fns = {
    parsePrometheus: api.parsePrometheus,
    counterRate: api.counterRate,
  };
  api.stop();
  page.window.close();
  return fns;
}

// ---------------------------------------------------------------------------
// Parser unit tests (intents/metrics.md "Prometheus parser")
// ---------------------------------------------------------------------------

test('parser: the full sample (with and without labels) parses to the expected numeric map', () => {
  const { parsePrometheus } = pureFns();
  const map = parsePrometheus(SAMPLE_METRICS);
  assert.deepEqual(asPlain(map), {
    'llamacpp:predicted_tokens_seconds': 42.5,
    'llamacpp:prompt_tokens_seconds': 100.25,
    'llamacpp:requests_processing': 1,
    'llamacpp:requests_deferred': 2,
    'llamacpp:n_busy_slots_per_decode': 0.5,
    'llamacpp:tokens_predicted_total': 1000,
    'llamacpp:tokens_predicted_seconds_total': 20,
    'llamacpp:prompt_tokens_total': 5000,
    'llamacpp:prompt_tokens_cached_total': 250,
    'llamacpp:prompt_seconds_total': 3,
    'llamacpp:n_decode_total': 100,
    'llamacpp:n_tokens_max': 4096,
    'llamacpp:spec_decode_num_draft_tokens_total': 0,
    'llamacpp:spec_decode_num_accepted_tokens_total': 0,
    'llamacpp:spec_decode_num_drafts_total': 0,
    'llamacpp:spec_decode_num_accepted_tokens_per_pos_total': 7, // labels ignored
  });
});

test('parser: # comment lines (and blank lines) are skipped', () => {
  const { parsePrometheus } = pureFns();
  const doc = [
    '# HELP llamacpp:n_decode_total Total llama_decode() calls',
    '# TYPE llamacpp:n_decode_total counter',
    '',
    '# another bare comment',
    'llamacpp:n_decode_total 42',
  ].join('\n');
  assert.deepEqual(asPlain(parsePrometheus(doc)), {
    'llamacpp:n_decode_total': 42,
  });
});

test('parser: an unknown metric name is ignored — no hard-fail, known names still parse', () => {
  const { parsePrometheus } = pureFns();
  const doc = [
    'llamacpp:some_brand_new_future_metric 3.14',
    'llamacpp:n_decode_total 100',
  ].join('\n');
  let map;
  assert.doesNotThrow(() => { map = parsePrometheus(doc); }, 'unknown name must not throw');
  assert.equal(map['llamacpp:n_decode_total'], 100, 'known names still parse');
});

test('parser: garbage and malformed lines are skipped, never thrown on', () => {
  const { parsePrometheus } = pureFns();
  const doc = [
    'this is not prometheus at all',
    'llamacpp:tokens_predicted_total', // name without value
    'llamacpp:tokens_predicted_total abc', // non-numeric value
    'llamacpp:broken{unbalanced 12', // unmatched label block
    'foo bar baz', // extra tokens
    '',
    'llamacpp:n_decode_total 5',
  ].join('\n');
  let map;
  assert.doesNotThrow(() => { map = parsePrometheus(doc); }, 'garbage must not throw');
  assert.equal(map['llamacpp:n_decode_total'], 5);
  assert.ok(!('llamacpp:tokens_predicted_total' in map), 'malformed lines contribute nothing');
});

test('parser: duplicate name (multiple label series) keeps the first value', () => {
  const { parsePrometheus } = pureFns();
  const doc = [
    'llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position=0} 7',
    'llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position=1} 9',
  ].join('\n');
  const map = parsePrometheus(doc);
  assert.equal(map['llamacpp:spec_decode_num_accepted_tokens_per_pos_total'], 7);
});

// ---------------------------------------------------------------------------
// Rate math (intents/metrics.md "Counters and rates")
// ---------------------------------------------------------------------------

test('rate: positive delta -> per-second rate; ×60 is tokens/min', () => {
  const { counterRate } = pureFns();
  assert.equal(counterRate(100, 200, 10), 10, 'Δ100 over 10 s = 10/s');
  assert.equal(counterRate(100, 200, 10) * 60, 600, '×60 = 600/min');
});

test('rate: a counter that decreased (server restart) clamps the delta to 0', () => {
  const { counterRate } = pureFns();
  assert.equal(counterRate(500, 200, 10), 0, 'negative delta clamps to 0');
});

test('rate: unknown samples -> null; zero elapsed time -> 0 (no divide by zero)', () => {
  const { counterRate } = pureFns();
  assert.equal(counterRate(null, 200, 10), null, 'missing previous sample');
  assert.equal(counterRate(100, null, 10), null, 'missing current sample');
  assert.equal(counterRate(100, 200, 0), 0, 'dt = 0');
  assert.equal(counterRate(200, 100, -5), 0, 'clock went backwards');
});

// ---------------------------------------------------------------------------
// Card integration tests (intents/metrics.md "Server metric cards")
// ---------------------------------------------------------------------------

test('cards start empty ("—") before the first sample', async () => {
  await withPage('http://localhost/', async (page) => {
    for (const id of ['gen-tps', 'prompt-tps', 'busy-slots', 'total-gen', 'total-prompt', 'decode-calls']) {
      assert.equal(card(page, id), '—', `${id} starts at —`);
    }
  });
});

test('cards: two samples 10 s apart -> gauges show current values, tokens/min = (Δ/10)×60', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    const sample0 = {
      'llamacpp:predicted_tokens_seconds': 42.5,
      'llamacpp:prompt_tokens_seconds': 95.5,
      'llamacpp:requests_processing': 1,
      'llamacpp:requests_deferred': 2,
      'llamacpp:tokens_predicted_total': 1000,
      'llamacpp:prompt_tokens_total': 5000,
      'llamacpp:n_decode_total': 100,
    };
    const sample1 = {
      'llamacpp:predicted_tokens_seconds': 41.7,
      'llamacpp:prompt_tokens_seconds': 96.2,
      'llamacpp:requests_processing': 2,
      'llamacpp:requests_deferred': 0,
      'llamacpp:tokens_predicted_total': 1200,
      'llamacpp:prompt_tokens_total': 5300,
      'llamacpp:n_decode_total': 110,
    };

    let doc = metricsDoc(sample0);
    page.fetchStub.set(METRICS_URL, () => textResponse(doc));
    await llmvitals.tickMetrics(T0);
    // First sample: gauges/counters render, but no rate is known yet.
    assert.equal(card(page, 'gen-tps'), '42.5', 'first sample shows the gauge value');
    assert.equal(card(page, 'gen-rate'), '—', 'no rate before a second sample');

    doc = metricsDoc(sample1);
    page.fetchStub.set(METRICS_URL, () => textResponse(doc));
    await llmvitals.tickMetrics(T0 + 10000);
    assert.equal(card(page, 'gen-tps'), '41.7', 'gen tok/s = latest gauge value');
    assert.equal(card(page, 'prompt-tps'), '96.2', 'prompt tok/s = latest gauge value');
    assert.equal(card(page, 'busy-slots'), '2', 'busy slots = requests_processing');
    assert.equal(card(page, 'queued'), 'queued: 0', 'queued = requests_deferred');
    assert.equal(card(page, 'total-gen'), '1200', 'total generated = latest counter');
    assert.equal(card(page, 'gen-rate'), '1200 tok/min', 'tokens/min = (Δ200/10 s) × 60');
    assert.equal(card(page, 'total-prompt'), '5300', 'total prompt = latest counter');
    assert.equal(card(page, 'prompt-rate'), '1800 tok/min', 'tokens/min = (Δ300/10 s) × 60');
    assert.equal(card(page, 'decode-calls'), '110', 'decode calls = n_decode_total');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('cards: a counter reset between samples clamps tokens/min to 0 — no negative values rendered', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;

    const sample0 = {
      'llamacpp:predicted_tokens_seconds': 30,
      'llamacpp:tokens_predicted_total': 500,
      'llamacpp:prompt_tokens_total': 900,
    };
    // Server restarted: counters went down.
    const sample1 = {
      'llamacpp:predicted_tokens_seconds': 25,
      'llamacpp:tokens_predicted_total': 200,
      'llamacpp:prompt_tokens_total': 100,
    };

    let doc = metricsDoc(sample0);
    page.fetchStub.set(METRICS_URL, () => textResponse(doc));
    await llmvitals.tickMetrics(T0);
    doc = metricsDoc(sample1);
    page.fetchStub.set(METRICS_URL, () => textResponse(doc));
    await llmvitals.tickMetrics(T0 + 10000);

    assert.equal(card(page, 'gen-rate'), '0 tok/min', 'clamped delta -> 0 tok/min');
    assert.equal(card(page, 'prompt-rate'), '0 tok/min', 'clamped delta -> 0 tok/min');
    for (const id of ['gen-tps', 'prompt-tps', 'busy-slots', 'queued', 'total-gen', 'gen-rate', 'total-prompt', 'prompt-rate', 'decode-calls']) {
      assert.ok(!card(page, id).includes('-'), `no negative value in ${id}: ${card(page, id)}`);
    }
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('labeling rule: the requests_processing card is labeled "busy slots", not requests', async () => {
  await withPage('http://localhost/', async (page) => {
    const label = page.document.getElementById('busy-slots-label').textContent;
    assert.match(label.trim().toLowerCase(), /^busy slots$/, `label is "${label}"`);
    assert.ok(!label.toLowerCase().includes('request'), 'label must not say "request(s)"');
  });
});

test('cards: a failed /metrics fetch keeps the last-rendered values and never throws', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:predicted_tokens_seconds': 40,
      'llamacpp:n_decode_total': 77,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'gen-tps'), '40');

    page.fetchStub.set(METRICS_URL, () => Promise.reject(new Error('fetch failed: connection refused')));
    await llmvitals.tickMetrics(T0 + 1000);
    assert.equal(card(page, 'gen-tps'), '40', 'last-known gauge kept');
    assert.equal(card(page, 'decode-calls'), '77', 'last-known counter kept');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('cards: a non-2xx /metrics response keeps the last-rendered values', async () => {
  const T0 = 1700000000000;
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({
      'llamacpp:n_decode_total': 77,
    })));
    await llmvitals.tickMetrics(T0);
    assert.equal(card(page, 'decode-calls'), '77');

    page.fetchStub.set(METRICS_URL, () => textResponse('server error', 500));
    await llmvitals.tickMetrics(T0 + 1000);
    assert.equal(card(page, 'decode-calls'), '77', 'non-2xx keeps last-known values');
  });
});

// ---------------------------------------------------------------------------
// Polling cadence (intents/architecture.md "Injectable poll intervals")
// ---------------------------------------------------------------------------

test('metrics interval is registered at the poll cadence and the exposed callback fires a fetch', async () => {
  await withPage('http://localhost/?poll=250', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.timers.metricsMs, 250, 'metrics cadence follows ?poll=');
    assert.equal(typeof llmvitals.timers.fireMetrics, 'function');
    const regs = llmvitals.timers.registered.filter((t) => t.name === 'metrics');
    assert.equal(regs.length, 1, 'metrics interval registered exactly once');
    assert.equal(regs[0].ms, 250);

    let fired = 0;
    page.fetchStub.set(METRICS_URL, () => { fired += 1; return textResponse(''); });
    llmvitals.timers.fireMetrics();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fired, 1, 'the exposed interval callback fetches /metrics');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});
