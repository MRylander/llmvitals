'use strict';

// Bootstrap: the jsdom page harness, the mock llama-server, lint, and
// the static page layout.
//
// These tests validate the harness itself and the canned contract
// fixtures that every feature builds against.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { createPage } = require('./helpers/page.js');
const {
  createMockLlamaServer,
  defaultResponses,
} = require('./helpers/mock-llama-server.js');

// ---------------------------------------------------------------------------
// Page harness: loads the real index.html in jsdom
// ---------------------------------------------------------------------------

test('page loads in jsdom without JS errors', () => {
  const page = createPage();
  assert.equal(page.errors.length, 0, `page script errors: ${page.errors}`);
  assert.equal(page.rejections.length, 0, `unhandled rejections: ${page.rejections}`);
});

test('page title is "llmvitals"', () => {
  const page = createPage();
  assert.equal(page.title, 'llmvitals');
});

test('harness exposes the page document and a main element', () => {
  const page = createPage();
  assert.ok(page.document.querySelector('main'));
  assert.equal(page.document.title, 'llmvitals');
});

// ---------------------------------------------------------------------------
// Page harness: errors are not swallowed
// ---------------------------------------------------------------------------

test('harness surfaces an uncaught error from an inline page script', () => {
  const page = createPage({
    extraScript: 'throw new Error("boom: injected page error");',
  });
  assert.equal(page.errors.length, 1, 'one uncaught error expected');
  assert.match(page.errors[0].message, /boom: injected page error/);
});

test('unhandled page promise rejections are not swallowed (fail the process)', () => {
  // A genuinely unhandled rejection must surface as a process failure.
  // node --test would fail this test file if it happened here, so run
  // it in a child process and assert the failure is reported.
  const { spawnSync } = require('node:child_process');
  const child = spawnSync(
    process.execPath,
    ['--input-type=commonjs', '-e', `
      const { createPage } = require(${JSON.stringify(path.join(__dirname, 'helpers', 'page.js'))});
      createPage({ extraScript: "Promise.reject(new Error('boom: injected rejection'))" });
    `],
    { encoding: 'utf8' },
  );
  assert.notEqual(child.status, 0, 'child must exit non-zero');
  assert.match(child.stderr, /boom: injected rejection/);
});

test('harness fetch stub: page fetch calls are recorded and answered', async () => {
  const page = createPage();
  page.fetchStub.set('/health', () => Promise.resolve({ status: 200, json: () => Promise.resolve({ status: 'ok' }) }));
  const result = await page.window.fetch('/health');
  const calls = page.fetchStub.calls.filter((u) => u === '/health');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], '/health');
  assert.deepEqual(await result.json(), { status: 'ok' });
});

test('harness fetch stub: stubbed rejection rejects the page fetch', async () => {
  const page = createPage();
  page.fetchStub.set('/health', () => Promise.reject(new Error('connection refused')));
  await assert.rejects(() => page.window.fetch('/health'), /connection refused/);
});

test('harness canvas stub records draw calls', () => {
  const page = createPage();
  const canvas = page.document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  assert.ok(ctx, 'getContext("2d") must return the recording stub');
  ctx.clearRect(0, 0, 10, 10);
  ctx.fillRect(1, 2, 3, 4);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(5, 5);
  ctx.stroke();
  ctx.fillText('tok/s', 10, 20);
  const names = ctx.calls.map((c) => c.name);
  assert.deepEqual(names, [
    'clearRect', 'fillRect', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'fillText',
  ]);
  assert.deepEqual(ctx.calls[1].args, [1, 2, 3, 4]);
});

// ---------------------------------------------------------------------------
// Mock llama-server: contract fixtures
// ---------------------------------------------------------------------------

function parsePromText(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const i = line.lastIndexOf(' ');
    out[line.slice(0, i)] = Number(line.slice(i + 1));
  }
  return out;
}

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        resolve({ status: res.statusCode, body, json: () => JSON.parse(body) });
      });
    }).on('error', reject);
  });
}

test('mock server serves all four endpoints with 200 and contract-shaped JSON', async () => {
  const mock = await createMockLlamaServer();
  try {
    const health = await getJSON(`http://127.0.0.1:${mock.port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(health.json(), { status: 'ok' });

    const props = await getJSON(`http://127.0.0.1:${mock.port}/props`);
    assert.equal(props.status, 200);
    const p = props.json();
    assert.equal(typeof p.model_alias, 'string');
    assert.ok(p.model_alias.length > 0, 'model_alias is non-empty');
    assert.equal(typeof p.model_path, 'string');
    assert.equal(typeof p.total_slots, 'number');
    assert.ok(p.default_generation_settings, 'default_generation_settings present');
    assert.equal(typeof p.default_generation_settings.n_ctx, 'number');

    const metrics = await getJSON(`http://127.0.0.1:${mock.port}/metrics`);
    assert.equal(metrics.status, 200);
    const m = parsePromText(metrics.body);
    for (const name of [
      'llamacpp:predicted_tokens_seconds',
      'llamacpp:prompt_tokens_seconds',
      'llamacpp:requests_processing',
      'llamacpp:requests_deferred',
      'llamacpp:n_busy_slots_per_decode',
      'llamacpp:tokens_predicted_total',
      'llamacpp:prompt_tokens_total',
      'llamacpp:prompt_tokens_cached_total',
      'llamacpp:n_decode_total',
      'llamacpp:n_tokens_max',
      'llamacpp:spec_decode_num_draft_tokens_total',
      'llamacpp:spec_decode_num_accepted_tokens_total',
      'llamacpp:spec_decode_num_drafts_total',
    ]) {
      assert.equal(typeof m[name], 'number', `${name} present as a number`);
    }

    const slots = await getJSON(`http://127.0.0.1:${mock.port}/slots`);
    assert.equal(slots.status, 200);
    assert.ok(Array.isArray(slots.json()), '/slots is an array');
    for (const slot of slots.json()) {
      assert.equal(typeof slot.id, 'number');
      assert.equal(typeof slot.is_processing, 'boolean');
      assert.equal(typeof slot.n_ctx, 'number');
    }
  } finally {
    await mock.stop();
  }
});

test('mock server supports per-endpoint response overrides', async () => {
  const activeSlot = [
    {
      id: 0,
      is_processing: true,
      n_ctx: 8192,
      id_task: 1,
      n_prompt_tokens: 256,
      n_prompt_tokens_processed: 256,
      n_prompt_tokens_cache: 128,
      params: { temperature: 0.7, top_k: 40, top_p: 0.9, min_p: 0.05, n_predict: -1, seed: 42 },
      next_token: [{ n_decoded: 100, n_remain: 50, has_next_token: true, has_new_line: false }],
    },
    { id: 1, is_processing: false, n_ctx: 8192 },
  ];
  const mock = await createMockLlamaServer({
    overrides: {
      slots: activeSlot,
      metrics: { 'llamacpp:tokens_predicted_total': 12345 },
    },
  });
  try {
    const slots = await getJSON(`http://127.0.0.1:${mock.port}/slots`);
    assert.deepEqual(slots.json(), activeSlot);

    const metrics = await getJSON(`http://127.0.0.1:${mock.port}/metrics`);
    const m = parsePromText(metrics.body);
    assert.equal(m['llamacpp:tokens_predicted_total'], 12345);
    // Non-overridden gauges keep their fixture values.
    assert.equal(typeof m['llamacpp:predicted_tokens_seconds'], 'number');

    const health = await getJSON(`http://127.0.0.1:${mock.port}/health`);
    assert.deepEqual(health.json(), { status: 'ok' });
  } finally {
    await mock.stop();
  }
});

test('defaultResponses is the shared contract fixture (exact field names)', () => {
  assert.deepEqual(defaultResponses.health, { status: 'ok' });
  assert.ok('model_alias' in defaultResponses.props);
  assert.ok('total_slots' in defaultResponses.props);
  assert.ok(Array.isArray(defaultResponses.slots));
  assert.ok(
    'llamacpp:predicted_tokens_seconds' in defaultResponses.metrics,
    'metrics fixture uses llamacpp:predicted_tokens_seconds'
  );
});

test('mock server answers only the four contract endpoints', async () => {
  const mock = await createMockLlamaServer();
  try {
    const res = await getJSON(`http://127.0.0.1:${mock.port}/nope`);
    assert.equal(res.status, 404);
  } finally {
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// Lint: green on the shell, red on a deliberately broken script
// ---------------------------------------------------------------------------

function runLint(args) {
  const { spawnSync } = require('node:child_process');
  // shell: true so npm.cmd resolves on Windows
  return spawnSync('npm', ['run', 'lint', ...(args ?? [])], {
    encoding: 'utf8',
    shell: true,
    cwd: path.join(__dirname, '..'),
  });
}

test('npm run lint exits 0 on the index.html shell', () => {
  const r = runLint();
  assert.equal(r.status, 0, `lint failed:\n${r.stdout}\n${r.stderr}`);
  assert.ok(!r.stderr.includes('problem'), `lint reported problems:\n${r.stderr}`);
});

test('npm run lint fails on a deliberately broken page script', () => {
  // Linted from inside the repo so ESLint's base path covers the file.
  const brokenPath = path.join(__dirname, '..', '.tmp-broken-index.html');
  const broken = `<!doctype html>
<html><head><title>llmvitals</title></head><body><main></main>
<script>
var unusedVariable = 1;
if (true {
</script>
</body></html>`;
  fs.writeFileSync(brokenPath, broken);
  const r = runLint(['--', brokenPath]);
  fs.rmSync(brokenPath, { force: true });
  assert.notEqual(r.status, 0, `lint should fail:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr + r.stdout, /unusedVariable|Unexpected token/);
});

// ---------------------------------------------------------------------------
// package.json conventions
// ---------------------------------------------------------------------------

test('package.json: no build script, Node >= 18, devDependencies only', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.build, undefined, 'no build script');
  assert.ok(pkg.scripts.test, 'test script present');
  assert.ok(pkg.scripts.lint, 'lint script present');
  assert.ok(pkg.scripts['mock-server'], 'mock-server script present');
  assert.match(pkg.engines.node, /18/);
  assert.equal(pkg.dependencies, undefined, 'no production dependencies');
  assert.ok(pkg.devDependencies.jsdom, 'jsdom is a devDependency');
  assert.ok(pkg.devDependencies.eslint, 'eslint is a devDependency');
});

test('node_modules is gitignored', () => {
  const ignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  assert.match(ignore, /node_modules\//);
});

// ---------------------------------------------------------------------------
// Static page layout (intents/architecture.md "Layout")
// ---------------------------------------------------------------------------

test('layout: a single-column @media breakpoint exists in the stylesheet', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(
    html,
    /@media\s*\(\s*max-width:\s*719px\s*\)\s*\{[\s\S]*?grid-template-columns:\s*1fr/,
    'a max-width breakpoint collapses the card grid to a single column'
  );
});

test('layout: the history charts get a two-column grid and fit their cards', () => {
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
// NOTE: no line-count assertion here — the architecture file-size
// standard (no numeric target) lives in intents/architecture.md and is
// revised there if it ever changes.
