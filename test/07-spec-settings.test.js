'use strict';

// M7: speculative stats, settings bar, polish.
//
// Covers intents/speculative.md (visibility rule: section absent from
// the DOM while all spec counters are 0; acceptance rate and mean
// acceptance length; per-position values only when present; zero
// denominators render `--`; gen tok/s threshold colors) and
// intents/config.md M7 (the in-page settings bar: validate + apply
// immediately + persist to localStorage; precedence URL param >
// localStorage > default, invalid stored values falling through).
//
// Driven through window.llmvitals and real DOM events (button click) —
// no test waits for a real timer tick (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createPage } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const HW_BASE = 'http://localhost:8083';
const METRICS_URL = `${BASE}/metrics`;
const CONFIG_KEY = 'llmvitals.config';

const DEFAULT_CONFIG = { server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'system' };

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
const timerMs = (llmvitals, name) =>
  llmvitals.timers.registered.filter((t) => t.name === name)[0].ms;
const storedConfig = (page) =>
  JSON.parse(page.window.localStorage.getItem(CONFIG_KEY));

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

// ---------------------------------------------------------------------------
// Settings bar (intents/config.md "The settings bar (M7)")
// ---------------------------------------------------------------------------

test('settings bar: inputs are pre-filled with the effective config', async () => {
  await withPage('http://localhost/', async (page) => {
    assert.equal(el(page, 'settings-server').value, DEFAULT_CONFIG.server);
    assert.equal(el(page, 'settings-hw').value, DEFAULT_CONFIG.hw);
    assert.equal(el(page, 'settings-poll').value, '1000');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('settings: saving poll 500 applies immediately (timers + next fetch) and persists to localStorage', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    el(page, 'settings-poll').value = '500';
    el(page, 'settings-save').click();

    assert.equal(llmvitals.config.pollMs, 500, 'config updated');
    for (const name of ['health', 'metrics', 'slots']) {
      assert.equal(timerMs(llmvitals, name), 500, `${name} interval re-created at 500 ms`);
    }
    assert.deepEqual(storedConfig(page), { ...DEFAULT_CONFIG, pollMs: 500 },
      'the resulting config (pollMs 500) is persisted');
    assert.equal(el(page, 'settings-poll').value, '500', 'input reflects the applied value');

    // The next /health fetch still goes to the (unchanged) server base.
    page.fetchStub.set(`${BASE}/health`, () => ({ status: 200, ok: true }));
    await llmvitals.tickHealth();
    assert.ok(page.fetchStub.calls.includes(`${BASE}/health`));
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('settings: saving a new server base changes the next fetch target and persists', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    const target = 'http://192.168.1.5:1234';
    el(page, 'settings-server').value = target;
    el(page, 'settings-save').click();

    assert.equal(llmvitals.config.server, target, 'server base updated');
    assert.equal(storedConfig(page).server, target, 'persisted');
    assert.equal(storedConfig(page).hw, HW_BASE, 'other values kept');
    assert.equal(storedConfig(page).pollMs, 1000, 'other values kept');

    page.fetchStub.set(`${target}/health`, () => ({ status: 200, ok: true }));
    await llmvitals.tickHealth();
    assert.ok(
      page.fetchStub.calls.includes(`${target}/health`),
      `the next health fetch went to the saved base: ${page.fetchStub.calls}`
    );
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('settings: invalid inputs are ignored (current value kept, never persisted, no throw)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    el(page, 'settings-poll').value = 'abc';
    el(page, 'settings-server').value = 'localhost:9999';
    el(page, 'settings-hw').value = 'ftp://example.com';
    el(page, 'settings-save').click();

    assert.equal(llmvitals.config.pollMs, 1000, 'invalid poll ignored');
    assert.equal(llmvitals.config.server, BASE, 'invalid server ignored');
    assert.equal(llmvitals.config.hw, HW_BASE, 'invalid hw ignored');
    const stored = page.window.localStorage.getItem(CONFIG_KEY);
    if (stored !== null) {
      assert.deepEqual(JSON.parse(stored), DEFAULT_CONFIG, 'only valid values persisted');
    }
    assert.equal(el(page, 'settings-poll').value, '1000', 'input reset to the effective value');
    assert.equal(el(page, 'settings-server').value, BASE, 'input reset to the effective value');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Precedence on load: URL param > localStorage > default
// (intents/config.md "Precedence (M7)")
// ---------------------------------------------------------------------------

test('fresh load with a stored config and no URL params polls at the stored cadence', async () => {
  const stored = { ...DEFAULT_CONFIG, pollMs: 500 };
  await withPage({
    storage: { [CONFIG_KEY]: JSON.stringify(stored) },
  }, async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.config.pollMs, 500, 'stored poll applied');
    assert.equal(llmvitals.config.server, BASE);
    assert.equal(llmvitals.config.hw, HW_BASE);
    assert.equal(timerMs(llmvitals, 'health'), 500, 'health interval at the stored cadence');
    assert.equal(timerMs(llmvitals, 'metrics'), 500);
    assert.equal(timerMs(llmvitals, 'slots'), 500);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('fresh load with a stored server base fetches from it', async () => {
  const target = 'http://10.0.0.7:1234';
  await withPage({
    storage: { [CONFIG_KEY]: JSON.stringify({ ...DEFAULT_CONFIG, server: target }) },
  }, async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.config.server, target, 'stored server applied');
    page.fetchStub.set(`${target}/health`, () => ({ status: 200, ok: true }));
    await llmvitals.tickHealth();
    assert.ok(page.fetchStub.calls.includes(`${target}/health`),
      `health polled at the stored base: ${page.fetchStub.calls}`);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('precedence: ?poll=1000 wins over a stored pollMs of 500', async () => {
  const stored = { ...DEFAULT_CONFIG, pollMs: 500 };
  await withPage({
    url: 'http://localhost/?poll=1000',
    storage: { [CONFIG_KEY]: JSON.stringify(stored) },
  }, async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.config.pollMs, 1000, 'URL param wins');
    assert.equal(timerMs(llmvitals, 'health'), 1000);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('precedence: a stored value fills in what a URL param does not provide (and vice versa)', async () => {
  await withPage({
    url: 'http://localhost/?poll=250',
    storage: { [CONFIG_KEY]: JSON.stringify({ ...DEFAULT_CONFIG, hw: 'http://10.0.0.9:8083' }) },
  }, async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.config.pollMs, 250, 'poll from the URL param');
    assert.equal(llmvitals.config.hw, 'http://10.0.0.9:8083', 'hw from storage');
    assert.equal(llmvitals.config.server, BASE, 'server from the default');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('load: invalid stored values fall through to the default; corrupted JSON is treated as absent', async () => {
  const cases = [
    // [stored value, expected config]
    [JSON.stringify({ ...DEFAULT_CONFIG, pollMs: -5, server: 'not a url', hw: 'ftp://x' }), DEFAULT_CONFIG],
    ['{corrupted json', DEFAULT_CONFIG],
    ['[1,2,3]', DEFAULT_CONFIG],
    [JSON.stringify({ pollMs: 'nope' }), DEFAULT_CONFIG],
  ];
  for (const [storedValue, expected] of cases) {
    await withPage({
      storage: { [CONFIG_KEY]: storedValue },
    }, async (page) => {
      assert.deepEqual(
        {
          server: page.window.llmvitals.config.server,
          hw: page.window.llmvitals.config.hw,
          pollMs: page.window.llmvitals.config.pollMs,
          theme: page.window.llmvitals.config.theme,
        },
        expected,
        `stored ${storedValue} -> defaults`
      );
      assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    });
  }
});

test('load: an invalid URL param does not fall through to an invalid stored value either (all fall to the default)', async () => {
  await withPage({
    url: 'http://localhost/?poll=0',
    storage: { [CONFIG_KEY]: JSON.stringify({ ...DEFAULT_CONFIG, pollMs: -5 }) },
  }, async (page) => {
    assert.equal(page.window.llmvitals.config.pollMs, 1000, 'invalid at both levels -> default');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Responsive layout (M7, intents/architecture.md)
// ---------------------------------------------------------------------------

test('layout: a single-column @media breakpoint exists in the stylesheet', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(
    html,
    /@media\s*\(\s*max-width:\s*719px\s*\)\s*\{[\s\S]*?grid-template-columns:\s*1fr/,
    'a max-width breakpoint collapses the card grid to a single column'
  );
});

test('layout: the history charts get a two-column grid and fit their cards', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(
    html,
    /\.charts\s*\{\s*grid-template-columns:\s*1fr\s+1fr/,
    'the chart grid is two equal columns, not the generic card grid'
  );
  assert.match(
    html,
    /\.chart-card canvas\s*\{[^}]*width:\s*100%/,
    'chart canvases scale to their card width instead of overflowing it'
  );
});
// NOTE: no line-count assertion here — the architecture line budget
// lives in intents/architecture.md and is revised there when a
// milestone exceeds it.
