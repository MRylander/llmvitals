'use strict';

// Speculative decoding (intents/speculative.md): the visibility rule
// (section absent from the DOM while all spec counters are 0),
// acceptance rate and mean acceptance length, per-position values only
// when present, zero denominators rendering `--`, and the gen tok/s
// threshold colors.
//
// Driven through window.llmvitals — no test waits for a real timer tick
// (intents/architecture.md).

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

// Serialize a metric-name -> number map as Prometheus text (no comments).
const metricsDoc = (m) =>
  Object.entries(m).map(([name, value]) => `${name} ${value}`).join('\n') + '\n';

const specDoc = ({ draftTokens, accepted, drafts, perPos = null, genTps = 0 }) => {
  const lines = [
    `llamacpp:predicted_tokens_seconds ${genTps}`,
    `llamacpp:spec_decode_num_draft_tokens_total ${draftTokens}`,
    `llamacpp:spec_decode_num_accepted_tokens_total ${accepted}`,
    `llamacpp:spec_decode_num_drafts_total ${drafts}`,
  ];
  if (perPos) {
    for (const [pos, value] of Object.entries(perPos)) {
      lines.push(`llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position=${pos}} ${value}`);
    }
  }
  return lines.join('\n') + '\n';
};

async function withPage(options, fn) {
  const url = typeof options === 'string' ? options : 'http://localhost/';
  const page = createPage(
    typeof options === 'string' ? { url } : { url, ...options }
  );
  try {
    await fn(page);
  } finally {
    if (page.window.llmvitals) page.window.llmvitals.stop();
    page.window.close();
  }
}

const text = (page, id) => page.document.getElementById(id).textContent;
const el = (page, id) => page.document.getElementById(id);

// ---------------------------------------------------------------------------
// Spec visibility (intents/speculative.md "Visibility rule")
// ---------------------------------------------------------------------------

test('spec visibility: fresh page has no speculative section in the DOM', async () => {
  await withPage('http://localhost/', async (page) => {
    assert.equal(el(page, 'spec-section'), null, 'absent before any sample');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('spec visibility: all-zero spec counters -> no speculative section in the DOM', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 0, accepted: 0, drafts: 0 })));
    await llmvitals.tickMetrics();
    assert.equal(el(page, 'spec-section'), null, 'all zeros -> absent');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('spec visibility: a non-zero counter shows the section; back to all zeros removes it again', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 10, accepted: 4, drafts: 5 })));
    await llmvitals.tickMetrics();
    assert.ok(el(page, 'spec-section'), 'non-zero -> section present');
    assert.equal(el(page, 'spec-section').hidden, false, 'and visible');

    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 0, accepted: 0, drafts: 0 })));
    await llmvitals.tickMetrics();
    assert.equal(el(page, 'spec-section'), null, 'all zeros again -> removed');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('spec visibility: a failed /metrics fetch keeps the last section state', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 10, accepted: 4, drafts: 5 })));
    await llmvitals.tickMetrics();
    assert.ok(el(page, 'spec-section'), 'section present after a good sample');

    page.fetchStub.set(METRICS_URL, () => Promise.reject(new Error('connection refused')));
    await llmvitals.tickMetrics();
    assert.ok(el(page, 'spec-section'), 'still present after a failed fetch');
    assert.equal(text(page, 'spec-accept'), '40 %', 'last-known values kept');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

// ---------------------------------------------------------------------------
// Spec values (intents/speculative.md "Formulas")
// ---------------------------------------------------------------------------

test('spec values: draft_tokens 100, accepted 60, drafts 50 -> acceptance 60 %, mean length 2.2', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 100, accepted: 60, drafts: 50 })));
    await llmvitals.tickMetrics();

    const section = el(page, 'spec-section');
    assert.ok(section, 'the speculative section exists');
    assert.equal(text(page, 'spec-accept'), '60 %', 'acceptance rate');
    assert.equal(text(page, 'spec-mean'), '2.2', 'mean acceptance length');
    assert.equal(text(page, 'spec-drafts'), '50', 'drafts counter shown');
    assert.match(text(page, 'spec-draft-sub'), /60/);
    assert.match(text(page, 'spec-draft-sub'), /100/);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('spec values: zero denominators render -- (never a division by zero)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    // accepted > 0 keeps the section visible, but both denominators are 0.
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 0, accepted: 5, drafts: 0 })));
    await llmvitals.tickMetrics();

    assert.ok(el(page, 'spec-section'), 'section still visible (accepted > 0)');
    assert.equal(text(page, 'spec-accept'), '--', 'draft_tokens 0 -> --');
    assert.equal(text(page, 'spec-mean'), '--', 'drafts 0 -> --');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('specAcceptPct / specMeanLen: pure functions with null on zero denominators', async () => {
  await withPage('http://localhost/', async (page) => {
    const { specAcceptPct, specMeanLen } = page.window.llmvitals;
    assert.equal(specAcceptPct(60, 100), 60);
    assert.equal(specAcceptPct(0, 0), null, 'zero draft_tokens -> unknown');
    assert.equal(specAcceptPct(5, null), null, 'missing input -> unknown');
    assert.equal(specMeanLen(60, 50), 2.2);
    assert.equal(specMeanLen(0, 10), 1, 'no accepted drafts -> exactly 1');
    assert.equal(specMeanLen(5, 0), null, 'zero drafts -> unknown');
  });
});

test('per-position: shown only when present, in ascending position order', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    const perPositionAccepted = llmvitals.perPositionAccepted;

    // Pure function: label-aware, unlike the name->first-value parser.
    // (JSON round-trip: the result lives in the jsdom realm.)
    const asPlain = (v) => JSON.parse(JSON.stringify(v));
    const parsed = perPositionAccepted(specDoc({ draftTokens: 1, accepted: 1, drafts: 1, perPos: { 1: 30, 0: 60 } }));
    assert.deepEqual(asPlain(parsed), { 0: 60, 1: 30 });
    assert.deepEqual(asPlain(perPositionAccepted(specDoc({ draftTokens: 1, accepted: 1, drafts: 1 }))), {},
      'absent series -> empty');

    // Rendering: no per-position series -> empty line.
    page.fetchStub.set(METRICS_URL, () => textResponse(specDoc({ draftTokens: 10, accepted: 4, drafts: 5 })));
    await llmvitals.tickMetrics();
    assert.equal(text(page, 'spec-per-pos'), '', 'no per-position line when absent');

    // Rendering: present -> ascending positions.
    page.fetchStub.set(METRICS_URL, () => textResponse(
      specDoc({ draftTokens: 10, accepted: 4, drafts: 5, perPos: { 1: 30, 0: 60 } })
    ));
    await llmvitals.tickMetrics();
    assert.equal(text(page, 'spec-per-pos'), 'pos 0: 60  ·  pos 1: 30');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Gen tok/s threshold colors (intents/speculative.md "Threshold colors")
// ---------------------------------------------------------------------------

test('genTpsColorClass: > 40 green, > 15 amber, otherwise red (boundaries: 40 amber, 15 red)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { genTpsColorClass } = page.window.llmvitals;
    assert.equal(genTpsColorClass(45), 'gen-tps-green');
    assert.equal(genTpsColorClass(40), 'gen-tps-amber', 'exactly 40 -> amber');
    assert.equal(genTpsColorClass(20), 'gen-tps-amber');
    assert.equal(genTpsColorClass(15), 'gen-tps-red', 'exactly 15 -> red');
    assert.equal(genTpsColorClass(10), 'gen-tps-red');
    assert.equal(genTpsColorClass(0), 'gen-tps-red');
    assert.equal(genTpsColorClass(null), null, 'unknown -> no class');
  });
});

test('gen-tok/s card carries the matching threshold class (gauge fallback, no active slots)', async () => {
  for (const [value, cls] of [[45, 'gen-tps-green'], [40, 'gen-tps-amber'], [15, 'gen-tps-red']]) {
    await withPage('http://localhost/', async (page) => {
      const { llmvitals } = page.window;
      page.fetchStub.set(METRICS_URL, () => textResponse(metricsDoc({ 'llamacpp:predicted_tokens_seconds': value })));
      await llmvitals.tickMetrics();
      assert.equal(text(page, 'gen-tps'), String(value), `card shows ${value}`);
      assert.ok(
        el(page, 'gen-tps').className.includes(cls),
        `class is ${cls}, got "${el(page, 'gen-tps').className}"`
      );
      assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    });
  }
});
