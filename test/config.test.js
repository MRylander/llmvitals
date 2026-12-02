'use strict';

// Config (intents/config.md): URL parameters, the in-page settings bar
// (validate + apply immediately + persist to localStorage), and the
// load-time precedence (URL param > localStorage > default, invalid
// values falling through to the next lower level).
//
// Driven through window.llmvitals and real DOM events (button click) —
// no test waits for a real timer tick (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');

const BASE = 'http://localhost:8080';
const HW_BASE = 'http://localhost:8083';
const CONFIG_KEY = 'llmvitals.config';

const DEFAULT_CONFIG = { server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'system' };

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

const el = (page, id) => page.document.getElementById(id);
const timerMs = (llmvitals, name) =>
  llmvitals.timers.registered.filter((t) => t.name === name)[0].ms;
const storedConfig = (page) =>
  JSON.parse(page.window.localStorage.getItem(CONFIG_KEY));

// ---------------------------------------------------------------------------
// Settings bar (intents/config.md "The settings bar")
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
// (intents/config.md "Precedence")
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
