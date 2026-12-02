'use strict';

// Connectivity: skeleton + status.
//
// Covers intents/connectivity.md (online/offline badge, identity line,
// /props 60 s refresh + hot-swap, clock) and intents/config.md
// (server/poll URL params, defaults, validation).
//
// The page's polling/state logic is driven directly through the
// window.llmvitals API (plain functions, per intents/architecture.md
// "Testability rules") — no test waits for a real 1000 ms tick.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPage } = require('./helpers/page.js');
const { DEFAULT_PROPS } = require('./helpers/mock-llama-server.js');

const BASE = 'http://localhost:8080';
const HEALTH_URL = `${BASE}/health`;
const PROPS_URL = `${BASE}/props`;

function jsonResponse(body, status = 200) {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) };
}

const healthOk = () => jsonResponse({ status: 'ok' });
const healthDown = () => Promise.reject(new Error('fetch failed: connection refused'));

/**
 * Load a fresh page and guarantee its timers are stopped and the window
 * closed when done, so real timers never keep the test process alive.
 */
async function withPage(url, fn) {
  const page = createPage({ url });
  try {
    await fn(page);
  } finally {
    if (page.window.llmvitals) page.window.llmvitals.stop();
    page.window.close();
  }
}

function badge(page) {
  const el = page.document.getElementById('status-badge');
  return { el, cls: el.className, text: el.textContent };
}

function identity(page) {
  return {
    model: page.document.getElementById('model-name').textContent,
    build: page.document.getElementById('build-info').textContent,
    slots: page.document.getElementById('total-slots').textContent,
  };
}

// ---------------------------------------------------------------------------
// Status badge: /health polling
// ---------------------------------------------------------------------------

test('health ok renders the online badge', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(HEALTH_URL, healthOk);
    await page.window.llmvitals.tickHealth();
    const b = badge(page);
    assert.match(b.cls, /online/);
    assert.equal(b.text, 'online');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('health non-2xx renders the offline badge', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(HEALTH_URL, () => jsonResponse({ status: 'error' }, 500));
    await page.window.llmvitals.tickHealth();
    assert.match(badge(page).cls, /offline/);
  });
});

test('health rejecting renders offline, no unhandled error, and a later ok flips back to online', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(HEALTH_URL, healthDown);
    await page.window.llmvitals.tickHealth();
    assert.match(badge(page).cls, /offline/);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);

    // Next successful check flips the badge back to online.
    page.fetchStub.set(HEALTH_URL, healthOk);
    await page.window.llmvitals.tickHealth();
    assert.match(badge(page).cls, /online/);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('health tick keeps polling after a failure (fetches keep happening)', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(HEALTH_URL, healthDown);
    await page.window.llmvitals.tickHealth();
    const callsAfterFirst = page.fetchStub.calls.filter((u) => u === HEALTH_URL).length;
    assert.ok(callsAfterFirst >= 1);
    await page.window.llmvitals.tickHealth();
    const callsAfterSecond = page.fetchStub.calls.filter((u) => u === HEALTH_URL).length;
    assert.equal(callsAfterSecond, callsAfterFirst + 1);
  });
});

// ---------------------------------------------------------------------------
// Identity line: /props
// ---------------------------------------------------------------------------

test('props renders model name, build info, and total slots in the identity line', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(PROPS_URL, () => jsonResponse(DEFAULT_PROPS));
    await page.window.llmvitals.tickProps();
    const id = identity(page);
    assert.equal(id.model, DEFAULT_PROPS.model_alias, 'model name from model_alias');
    assert.match(id.build, new RegExp(DEFAULT_PROPS.build_info.version));
    assert.equal(id.slots, 'slots: ' + DEFAULT_PROPS.total_slots);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('props fetch failure keeps the last-known identity and does not throw', async () => {
  await withPage('http://localhost/', async (page) => {
    page.fetchStub.set(PROPS_URL, () => jsonResponse(DEFAULT_PROPS));
    await page.window.llmvitals.tickProps();
    assert.equal(identity(page).model, DEFAULT_PROPS.model_alias);

    page.fetchStub.set(PROPS_URL, healthDown);
    await page.window.llmvitals.tickProps();
    assert.equal(identity(page).model, DEFAULT_PROPS.model_alias, 'last-known model kept');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

// ---------------------------------------------------------------------------
// /props 60 s refresh cadence + model hot-swap
// ---------------------------------------------------------------------------

test('props interval is registered at the 60 s cadence and a fired tick refreshes identity (hot-swap)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.timers.propsMs, 60000, 'props refresh interval is 60 s');
    assert.equal(typeof llmvitals.timers.fireProps, 'function');
    // Note: registered entries come from the jsdom realm, so compare
    // fields, not prototypes.
    const propsRegs = llmvitals.timers.registered.filter((t) => t.name === 'props');
    assert.equal(propsRegs.length, 1, 'props interval registered exactly once');
    assert.equal(propsRegs[0].ms, 60000, 'props interval registered at 60 s');

    // t = 0: initial props fetch.
    page.fetchStub.set(PROPS_URL, () => jsonResponse(DEFAULT_PROPS));
    llmvitals.timers.fireProps();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(identity(page).model, DEFAULT_PROPS.model_alias);

    // t = 60 s: the registered interval callback fires again; the server
    // now reports a different model (hot-swap).
    const swapped = { ...DEFAULT_PROPS, model_alias: 'swapped-model' };
    page.fetchStub.set(PROPS_URL, () => jsonResponse(swapped));
    llmvitals.timers.fireProps();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(identity(page).model, 'swapped-model', 'hot-swapped model reflected');
  });
});

// ---------------------------------------------------------------------------
// Wall clock
// ---------------------------------------------------------------------------

test('clock renders the wall time with an ISO datetime attribute', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.timers.clockMs, 1000);
    llmvitals.updateClock();
    const clock = page.document.getElementById('clock');
    assert.ok(clock.textContent.length > 0, 'clock shows a time');
    const parsed = new Date(clock.getAttribute('datetime'));
    assert.ok(!Number.isNaN(parsed.getTime()), 'datetime attribute is a valid ISO time');
    assert.ok(Math.abs(parsed.getTime() - Date.now()) < 5000, 'clock is current');
  });
});

// ---------------------------------------------------------------------------
// Config: ?server= and ?poll= (intents/config.md)
// ---------------------------------------------------------------------------

test('defaults: no params -> default server base and 1000 ms poll', async () => {
  await withPage('http://localhost/', async (page) => {
    const { config } = page.window.llmvitals;
    assert.equal(config.server, BASE);
    assert.equal(config.pollMs, 1000);
  });
});

test('?server= changes the base URL of all fetches', async () => {
  await withPage('http://localhost/?server=http%3A%2F%2F192.168.1.10%3A9999', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.config.server, 'http://192.168.1.10:9999');
    page.fetchStub.set('http://192.168.1.10:9999/health', healthOk);
    page.fetchStub.set('http://192.168.1.10:9999/props', () => jsonResponse(DEFAULT_PROPS));
    await llmvitals.tickHealth();
    await llmvitals.tickProps();
    const targets = new Set(page.fetchStub.calls);
    assert.ok(targets.has('http://192.168.1.10:9999/health'), 'health fetched from ?server= base');
    assert.ok(targets.has('http://192.168.1.10:9999/props'), 'props fetched from ?server= base');
    assert.ok(!targets.has(HEALTH_URL), 'default base not used');
  });
});

test('trailing slash on ?server= is normalized away', async () => {
  await withPage('http://localhost/?server=http%3A%2F%2F192.168.1.10%3A9999%2F', async (page) => {
    assert.equal(page.window.llmvitals.config.server, 'http://192.168.1.10:9999');
  });
});

test('invalid ?server= values fall back to the default (no throw)', async () => {
  const bad = [
    'localhost%3A8080',                // schemeless
    'not%20a%20url',                   // unparseable as absolute URL
    'ftp%3A%2F%2Fexample.com%3A8080',  // non-http(s) scheme
  ];
  for (const value of bad) {
    await withPage(`http://localhost/?server=${value}`, async (page) => {
      assert.equal(page.window.llmvitals.config.server, BASE, `server=${value} -> default`);
      assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    });
  }
});

test('?poll= sets the health interval; invalid values fall back to 1000 ms', async () => {
  const cases = [
    ['250', 250],
    ['0', 1000],
    ['-5', 1000],
    ['abc', 1000],
    ['Infinity', 1000],
  ];
  for (const [value, expected] of cases) {
    await withPage(`http://localhost/?poll=${value}`, async (page) => {
      assert.equal(
        page.window.llmvitals.config.pollMs, expected,
        `poll=${value} -> ${expected} ms`
      );
    });
  }
  // No poll param at all -> default.
  await withPage('http://localhost/', async (page) => {
    assert.equal(page.window.llmvitals.config.pollMs, 1000);
  });
});
