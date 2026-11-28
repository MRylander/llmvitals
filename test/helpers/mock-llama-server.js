'use strict';

// Mock llama-server: canned contract-conformant responses for the four
// endpoints the dashboard polls. These canned responses are the contract
// fixtures for the whole project — field names are the exact llama.cpp
// names.
//
// Usage, in tests:
//   const mock = await createMockLlamaServer({ overrides: { slots: [...] } });
//   ... fetch from http://127.0.0.1:${mock.port}/health etc. ...
//   await mock.stop();
//
// Usage, standalone:  npm run mock-server   (serves on :8080, or
// LLMVITALS_MOCK_PORT to override)
//
// Per-endpoint overrides let later milestones serve active slots,
// counter values, etc., without editing the fixture defaults below.
// `metrics` overrides merge over the defaults (metric name -> value).

const http = require('node:http');

// GET /metrics — Prometheus text, parsed into a metric-name -> value
// map here so the mock can serialize it. Defaults are plausible idle
// values; every later milestone overrides what it needs.
const DEFAULT_METRICS = {
  // gauges (current values / rates)
  'llamacpp:predicted_tokens_seconds': 0,
  'llamacpp:prompt_tokens_seconds': 0,
  'llamacpp:requests_processing': 0,
  'llamacpp:requests_deferred': 0,
  'llamacpp:n_busy_slots_per_decode': 0,
  // counters (cumulative since server start)
  'llamacpp:tokens_predicted_total': 0,
  'llamacpp:tokens_predicted_seconds_total': 0,
  'llamacpp:prompt_tokens_total': 0,
  'llamacpp:prompt_tokens_cached_total': 0,
  'llamacpp:prompt_seconds_total': 0,
  'llamacpp:n_decode_total': 0,
  'llamacpp:n_tokens_max': 0,
  'llamacpp:spec_decode_num_draft_tokens_total': 0,
  'llamacpp:spec_decode_num_accepted_tokens_total': 0,
  'llamacpp:spec_decode_num_drafts_total': 0,
};

// GET /slots — array, one object per slot. Default: two idle slots
// (metrics-only, as with slots_debug=0). Active-slot shape (id_task,
// n_prompt_tokens*, params, next_token[0]) is documented in
// `intents/slots.md` and overridden by tests that need it.
const DEFAULT_SLOTS = [
  { id: 0, is_processing: false, n_ctx: 8192 },
  { id: 1, is_processing: false, n_ctx: 8192 },
];

// GET /props — server identity, fetched once at start.
const DEFAULT_PROPS = {
  model_alias: 'mock-model',
  model_path: '/models/mock-model.gguf',
  model_ftype: 'F16',
  total_slots: 2,
  default_generation_settings: {
    n_ctx: 8192,
    temperature: 0.8,
    top_k: 40,
    top_p: 0.95,
    min_p: 0.05,
    seed: 4294967295,
    repeat_penalty: 1.1,
  },
  modalities: ['text'],
  build_info: {
    version: 'b9999-mock',
    backend: 'CPU',
  },
  is_sleeping: false,
};

// GET /health — lightweight online/offline probe.
const DEFAULT_HEALTH = { status: 'ok' };

const defaultResponses = {
  health: DEFAULT_HEALTH,
  props: DEFAULT_PROPS,
  slots: DEFAULT_SLOTS,
  metrics: { ...DEFAULT_METRICS },
};

function serializeMetrics(metrics) {
  const lines = [];
  for (const [name, value] of Object.entries(metrics)) {
    lines.push(`# TYPE ${name} untyped_metric`);
    lines.push(`${name} ${value}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Build the endpoint table, applying per-endpoint overrides:
 * health/props/slots take a full replacement body; metrics takes a map
 * of metric name -> number merged over the defaults.
 */
function makeEndpoints(overrides = {}) {
  const metrics = { ...DEFAULT_METRICS, ...(overrides.metrics ?? {}) };
  return {
    '/health': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.health ?? DEFAULT_HEALTH) },
    '/props': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.props ?? DEFAULT_PROPS) },
    '/slots': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.slots ?? DEFAULT_SLOTS) },
    '/metrics': { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', body: serializeMetrics(metrics) },
  };
}

/**
 * Start a mock llama-server on an ephemeral port.
 * @param {object} [options]
 * @param {object} [options.overrides] per-endpoint response overrides
 * @param {number} [options.port] port to bind (default: 0 = ephemeral)
 * @param {string} [options.host] interface to bind (default: 127.0.0.1)
 * @returns {Promise<{port: number, host: string, stop: () => Promise<void>}>}
 */
async function createMockLlamaServer(options = {}) {
  const endpoints = makeEndpoints(options.overrides);
  const host = options.host ?? '127.0.0.1';
  const server = http.createServer((req, res) => {
    const endpoint = endpoints[req.url.split('?')[0]];
    if (!endpoint) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(endpoint.status, { 'content-type': endpoint.contentType });
    res.end(endpoint.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const { port } = server.address();
  return {
    port,
    host,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = {
  createMockLlamaServer,
  defaultResponses,
  DEFAULT_METRICS,
  DEFAULT_SLOTS,
  DEFAULT_PROPS,
  DEFAULT_HEALTH,
  serializeMetrics,
};

// Standalone entry point: npm run mock-server
if (require.main === module) {
  const port = Number(process.env.LLMVITALS_MOCK_PORT ?? 8080);
  createMockLlamaServer({ port })
    .then((mock) => {
      console.log(`mock llama-server listening on http://127.0.0.1:${mock.port}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
