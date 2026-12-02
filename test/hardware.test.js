'use strict';

// Hardware: GPU/CPU/RAM/disk cards (UI only).
//
// Covers intents/hardware.md (and the `hw` param of intents/config.md):
// GPU/CPU/RAM/disk cards consuming the /hw JSON contract
// (intents/hardware.md), null → `--` rendering, `gpus: []` hiding only
// the GPU cards, the detection state machine (2 s fast poll → 5 s steady
// poll, 3 consecutive failures back to not-detected, localStorage
// persistence), the hardware sparklines (the shared chart contract), and the
// mock-server /hw fixture.
//
// Driven through window.llmvitals — no test waits for a real 2000 ms
// tick (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createPage } = require('./helpers/page.js');
const {
  createMockLlamaServer,
  DEFAULT_HW,
  HW_MULTI_GPU,
  HW_NULL_VALUES,
  HW_NO_GPUS,
  DEFAULT_HEALTH,
} = require('./helpers/mock-llama-server.js');

const HW_BASE = 'http://localhost:8083';
const HW_URL = `${HW_BASE}/hw`;

const jsonResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  json: () => Promise.resolve(body),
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

const text = (page, id) => page.document.getElementById(id).textContent;
const hwTimerMs = (llmvitals) =>
  llmvitals.timers.registered.filter((t) => t.name === 'hw')[0].ms;

const refused = () => Promise.reject(new Error('fetch failed: connection refused'));

// ---------------------------------------------------------------------------
// Config: the ?hw= URL param (intents/config.md)
// ---------------------------------------------------------------------------

test('config: hw defaults to http://localhost:8083', async () => {
  await withPage('http://localhost/', async (page) => {
    assert.equal(page.window.llmvitals.config.hw, HW_BASE);
  });
});

test('?hw= changes the polled base URL (asserted on the stubbed fetch target)', async () => {
  await withPage(
    'http://localhost/?hw=http%3A%2F%2F192.168.1.10%3A9999',
    async (page) => {
      const { llmvitals } = page.window;
      assert.equal(llmvitals.config.hw, 'http://192.168.1.10:9999');

      const target = 'http://192.168.1.10:9999/hw';
      page.fetchStub.set(target, () => jsonResponse(DEFAULT_HW));
      await llmvitals.tickHw();
      assert.ok(
        page.fetchStub.calls.includes(target),
        `/hw was polled at the ?hw= base: ${page.fetchStub.calls}`
      );
      assert.ok(
        !page.fetchStub.calls.includes(HW_URL),
        'the default base was not polled'
      );
      assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    }
  );
});

test('trailing slash on ?hw= is normalized away', async () => {
  await withPage(
    'http://localhost/?hw=http%3A%2F%2F192.168.1.10%3A9999%2F',
    async (page) => {
      assert.equal(page.window.llmvitals.config.hw, 'http://192.168.1.10:9999');
    }
  );
});

test('invalid ?hw= values fall back to the default (no throw)', async () => {
  for (const value of ['localhost:9999', 'ftp://example.com', 'not a url', '', '8083']) {
    await withPage(`http://localhost/?hw=${value}`, async (page) => {
      assert.equal(
        page.window.llmvitals.config.hw,
        HW_BASE,
        `hw=${value} -> default`
      );
      assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Cards: the sample contract populates every card (intents/hardware.md)
// ---------------------------------------------------------------------------

test('sample contract JSON populates the GPU, CPU, RAM, and disk cards', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();

    // GPU card: util/temp/power/fan/clocks/VRAM matching the JSON.
    assert.equal(text(page, 'hw-gpu-0-util'), '45 %');
    assert.equal(text(page, 'hw-gpu-0-temp'), '62 °C');
    assert.equal(text(page, 'hw-gpu-0-power'), '150.5 / 250 W');
    assert.equal(text(page, 'hw-gpu-0-fan'), '35 %');
    assert.equal(text(page, 'hw-gpu-0-clock'), '1800 / 9501 MHz');
    assert.equal(text(page, 'hw-gpu-0-vram'), '12288 / 16384 MiB');
    const gpuCard = page.document.getElementById('hw-gpu-card-0');
    assert.ok(gpuCard, 'the GPU card exists');
    assert.match(gpuCard.querySelector('.card-label').textContent, /RTX 5080/,
      'the GPU name is in the card label');
    assert.equal(
      page.document.getElementById('hw-gpu-0-util-fill').style.width,
      '45%',
      'the utilization bar tracks the util value'
    );

    // CPU card.
    assert.equal(text(page, 'hw-cpu-percent'), '25.3 %');
    assert.equal(text(page, 'hw-cpu-freq'), '3500 MHz');
    assert.equal(text(page, 'hw-cpu-cores'), '8 / 16');

    // RAM card.
    assert.equal(text(page, 'hw-ram-percent'), '38.8 %');
    assert.equal(text(page, 'hw-ram-used'), '12.4 / 32 GB');

    // Disk card.
    assert.equal(text(page, 'hw-disk-percent'), '24 %');
    assert.equal(text(page, 'hw-disk-used'), '120 / 500 GB');
    assert.equal(text(page, 'hw-disk-path'), 'C:');

    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

// ---------------------------------------------------------------------------
// Multi-GPU and gpus: [] (intents/hardware.md "Cards")
// ---------------------------------------------------------------------------

test('a two-entry gpus array renders two GPU cards with distinct values', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse(HW_MULTI_GPU));
    await llmvitals.tickHw();

    const card0 = page.document.getElementById('hw-gpu-card-0');
    const card1 = page.document.getElementById('hw-gpu-card-1');
    assert.ok(card0 && card1, 'two GPU cards rendered');
    assert.equal(text(page, 'hw-gpu-0-util'), '45 %', 'GPU 0 from the first entry');
    assert.equal(text(page, 'hw-gpu-1-util'), '80 %', 'GPU 1 from the second entry');
    assert.equal(text(page, 'hw-gpu-1-power'), '320 / 450 W');
    assert.match(card1.querySelector('.card-label').textContent, /RTX 4090/);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('gpus: [] hides only the GPU cards; CPU/RAM/disk remain visible and populated', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse(HW_NO_GPUS));
    await llmvitals.tickHw();

    assert.equal(page.document.getElementById('hw-gpu-card-0'), null,
      'no GPU cards for gpus: []');
    assert.equal(
      page.document.getElementById('hw-gpu-grid').children.length,
      0,
      'the GPU grid is empty'
    );
    assert.equal(text(page, 'hw-cpu-percent'), '12 %');
    assert.equal(text(page, 'hw-ram-percent'), '37.5 %');
    assert.equal(text(page, 'hw-disk-percent'), '36 %');
    assert.equal(page.document.getElementById('hardware-section').hidden, false,
      'the section stays visible for the system cards');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('a shrinking GPU count removes the stale cards', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse(HW_MULTI_GPU));
    await llmvitals.tickHw();
    assert.ok(page.document.getElementById('hw-gpu-card-1'), 'two cards after the multi poll');

    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();
    assert.ok(page.document.getElementById('hw-gpu-card-0'), 'card 0 kept');
    assert.equal(page.document.getElementById('hw-gpu-card-1'), null,
      'stale card 1 removed');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Null handling: `--`, never NaN (intents/hardware.md)
// ---------------------------------------------------------------------------

test('null fields render -- (no crash, no NaN in the DOM)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse(HW_NULL_VALUES));
    await llmvitals.tickHw();

    assert.equal(text(page, 'hw-gpu-0-fan'), '--', 'null fan -> --');
    assert.equal(text(page, 'hw-gpu-0-clock'), '-- / -- MHz', 'null clocks -> --');
    assert.equal(text(page, 'hw-gpu-0-power'), '60 / -- W', 'null power limit -> --');
    assert.equal(text(page, 'hw-gpu-0-temp'), '48 °C', 'known values still render');
    assert.equal(text(page, 'hw-cpu-freq'), '--', 'null CPU frequency -> --');
    const label = page.document.getElementById('hw-gpu-card-0')
      .querySelector('.card-label').textContent;
    assert.ok(!/NaN/.test(label), `null GPU name falls back, no NaN: ${label}`);

    assert.ok(
      !/NaN/.test(page.document.getElementById('hardware-section').innerHTML),
      'no NaN anywhere in the hardware section'
    );
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('a missing sub-object renders its card values as --, not a crash', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    page.fetchStub.set(HW_URL, () => jsonResponse({ gpus: [], cpu: null, ram: null, disk: null }));
    await llmvitals.tickHw();

    assert.equal(text(page, 'hw-cpu-percent'), '--');
    assert.equal(text(page, 'hw-ram-used'), '--');
    assert.equal(text(page, 'hw-disk-path'), '--');
    assert.equal(page.document.getElementById('hardware-section').hidden, false);
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Detection state machine (intents/hardware.md)
// ---------------------------------------------------------------------------

test('fresh page: the section is hidden and the pill says not detected (with the placeholder download link)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.state.hardware.detected, false);
    assert.equal(page.document.getElementById('hardware-section').hidden, true,
      'hidden until the first success');
    assert.equal(text(page, 'hw-pill'), 'hardware: not detected');
    const download = page.document.getElementById('hw-download');
    assert.ok(download, 'the placeholder download link exists');
    assert.equal(download.hidden, false, 'visible while not detected');
    assert.match(download.href, /releases/, 'points at the release page (placeholder)');
    assert.equal(hwTimerMs(llmvitals), 2000, 'fast 2 s cadence while not detected');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('3 consecutive refused /hw responses keep the section hidden; a subsequent success shows it, flips the pill to enabled, and persists the state', async () => {
  await withPage('http://localhost/', async (page) => {
    const llmvitals = page.window.llmvitals;
    const { state } = llmvitals;

    // Three consecutive refusals: stays not-detected. (The page's own
    // startup tick already polled once without a stub; let it settle,
    // then reset the counter so the assertions count exactly the three
    // below.)
    await new Promise((r) => setTimeout(r, 0));
    state.hardware.failures = 0;
    page.fetchStub.set(HW_URL, refused);
    for (let i = 0; i < 3; i++) await llmvitals.tickHw();
    assert.equal(state.hardware.detected, false);
    assert.equal(page.document.getElementById('hardware-section').hidden, true,
      'section hidden');
    assert.equal(text(page, 'hw-pill'), 'hardware: not detected', 'pill not detected');
    assert.equal(state.hardware.failures, 3, 'three consecutive failures counted');

    // A subsequent success: section shown, pill enabled, localStorage set.
    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, true, 'detected');
    assert.equal(page.document.getElementById('hardware-section').hidden, false,
      'section shown');
    assert.equal(text(page, 'hw-pill'), 'hardware: enabled', 'pill enabled');
    assert.equal(
      page.window.localStorage.getItem('llmvitals.hw'),
      '1',
      'the enabled state is persisted to localStorage'
    );
    assert.equal(page.document.getElementById('hw-download').hidden, true,
      'the download pointer is gone while enabled');
    assert.equal(state.hardware.failures, 0, 'success resets the failure counter');
    assert.equal(hwTimerMs(llmvitals), 5000, 'steady 5 s cadence while enabled');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('while enabled, fewer than 3 consecutive failures keep the section visible; the 3rd returns to not-detected (fast cadence, flag removed)', async () => {
  await withPage('http://localhost/', async (page) => {
    const llmvitals = page.window.llmvitals;
    const { state } = llmvitals;

    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, true);

    // Two failures: still visible, last-known values kept.
    page.fetchStub.set(HW_URL, refused);
    await llmvitals.tickHw();
    await llmvitals.tickHw();
    assert.equal(page.document.getElementById('hardware-section').hidden, false,
      'still visible after 2 failures');
    assert.equal(text(page, 'hw-gpu-0-util'), '45 %', 'last-known values kept');

    // The third failure: back to not-detected.
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, false);
    assert.equal(page.document.getElementById('hardware-section').hidden, true,
      'section hidden again');
    assert.equal(text(page, 'hw-pill'), 'hardware: not detected');
    assert.equal(page.window.localStorage.getItem('llmvitals.hw'), null,
      'the persisted flag is removed');
    assert.equal(hwTimerMs(llmvitals), 2000, 'back to the fast 2 s cadence');

    // It can be re-detected.
    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, true);
    assert.equal(page.window.localStorage.getItem('llmvitals.hw'), '1');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('a non-2xx or malformed /hw body counts as a failure', async () => {
  await withPage('http://localhost/', async (page) => {
    const llmvitals = page.window.llmvitals;
    const { state } = llmvitals;
    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, true);

    page.fetchStub.set(HW_URL, () => jsonResponse({ error: 'nope' }, 503));
    await llmvitals.tickHw();
    assert.equal(state.hardware.failures, 1, 'non-2xx counted as a failure');

    page.fetchStub.set(HW_URL, () => jsonResponse({ cpu: {} }));
    await llmvitals.tickHw();
    assert.equal(state.hardware.failures, 2, 'body without a gpus array counted as a failure');

    page.fetchStub.set(HW_URL, refused);
    await llmvitals.tickHw();
    assert.equal(state.hardware.detected, false, 'the 3rd failure hides the section');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
    assert.equal(page.rejections.length, 0, `rejections: ${page.rejections}`);
  });
});

test('initialHwInterval: the persisted flag selects the steady cadence (pure)', async () => {
  await withPage('http://localhost/', async (page) => {
    const { llmvitals } = page.window;
    assert.equal(llmvitals.HW_FAST_MS, 2000);
    assert.equal(llmvitals.HW_STEADY_MS, 5000);
    assert.equal(llmvitals.HW_FAILURE_LIMIT, 3);
    assert.equal(llmvitals.initialHwInterval('1'), 5000, 'flag set -> steady');
    assert.equal(llmvitals.initialHwInterval(null), 2000, 'no flag -> fast');
    assert.equal(llmvitals.initialHwInterval('0'), 2000, 'any other value -> fast');
  });
});

// ---------------------------------------------------------------------------
// Sparklines (intents/hardware.md, reusing the shared chart contract)
// ---------------------------------------------------------------------------

test('hardware sparklines: one sample per successful poll, capped at 30, drawn on the canvas', async () => {
  await withPage('http://localhost/', async (page) => {
    const llmvitals = page.window.llmvitals;
    const { state } = llmvitals;
    page.fetchStub.set(HW_URL, () => jsonResponse(DEFAULT_HW));

    for (let i = 0; i < 35; i++) await llmvitals.tickHw();

    const spark = state.hardware.spark;
    assert.equal(spark.gpu[0].length, 30, 'GPU util buffer capped at SPARKLINE_CAP');
    assert.equal(spark.gpu[0][29], 45, 'samples are the util values');
    assert.equal(spark.cpu.length, 30, 'CPU buffer capped');
    assert.equal(spark.ram.length, 30, 'RAM buffer capped');
    assert.equal(spark.disk.length, 30, 'disk buffer capped');

    const ctx = page.document.getElementById('hw-gpu-0-spark').getContext('2d');
    const strokes = ctx.calls.filter((c) => c.name === 'stroke').length;
    assert.ok(strokes >= 1, 'the sparkline was drawn (data line stroke)');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

test('null percent values are not sampled into the sparkline buffers', async () => {
  await withPage('http://localhost/', async (page) => {
    const llmvitals = page.window.llmvitals;
    const { state } = llmvitals;
    page.fetchStub.set(HW_URL, () => jsonResponse({
      gpus: [{ name: 'X', util: null, temp: 40, power: 50, power_limit: 100, fan: 20, clock_gpu: 1, clock_mem: 1, vram_used: 1, vram_total: 2, vram_free: 1 }],
      cpu: { percent: 10, freq_mhz: 1000, cores_physical: 1, cores_logical: 2 },
      ram: { used_gb: 1, total_gb: 2, percent: 10 },
      disk: { path: '/', used_gb: 1, total_gb: 2, percent: 10 },
    }));
    await llmvitals.tickHw();
    assert.equal(state.hardware.spark.gpu[0].length, 0, 'null util not sampled');
    assert.equal(state.hardware.spark.cpu.length, 1, 'known values still sampled');
    assert.equal(page.errors.length, 0, `page errors: ${page.errors}`);
  });
});

// ---------------------------------------------------------------------------
// Mock llama-server: the additive /hw route (intents/architecture.md)
// ---------------------------------------------------------------------------

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        resolve({ status: res.statusCode, body, headers: res.headers, json: () => JSON.parse(body) });
      });
    }).on('error', reject);
  });
}

test('mock server: /hw serves the sample GPU by default and honors per-endpoint overrides', async () => {
  const mock = await createMockLlamaServer();
  try {
    const def = await getJSON(`http://127.0.0.1:${mock.port}/hw`);
    assert.equal(def.status, 200);
    assert.equal(def.headers['content-type'], 'application/json');
    assert.deepEqual(def.json(), DEFAULT_HW, 'default body is the sample GPU');

    const multi = await createMockLlamaServer({ overrides: { hw: HW_MULTI_GPU } });
    try {
      const r = await getJSON(`http://127.0.0.1:${multi.port}/hw`);
      assert.deepEqual(r.json(), HW_MULTI_GPU, 'hw override: multi-GPU sample');
    } finally {
      await multi.stop();
    }

    const nulls = await createMockLlamaServer({ overrides: { hw: HW_NULL_VALUES } });
    try {
      const r = await getJSON(`http://127.0.0.1:${nulls.port}/hw`);
      assert.deepEqual(r.json(), HW_NULL_VALUES, 'hw override: null-value sample');
    } finally {
      await nulls.stop();
    }

    // The existing endpoints are unchanged alongside the new route.
    const health = await getJSON(`http://127.0.0.1:${mock.port}/health`);
    assert.deepEqual(health.json(), DEFAULT_HEALTH);
  } finally {
    await mock.stop();
  }
});
