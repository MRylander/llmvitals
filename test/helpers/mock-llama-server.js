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

// GET /hw — the local hardware monitor contract (consumed by
// intents/hardware.md). Default: a single fully-populated GPU sample. `gpus` is always an array; an
// unavailable value is null.
const DEFAULT_HW = {
  gpus: [{
    name: 'RTX 5080',
    util: 45, temp: 62,
    power: 150.5, power_limit: 250.0,
    fan: 35, clock_gpu: 1800, clock_mem: 9501,
    vram_used: 12288, vram_total: 16384, vram_free: 4096,
  }],
  cpu: { percent: 25.3, freq_mhz: 3500, cores_physical: 8, cores_logical: 16 },
  ram: { used_gb: 12.4, total_gb: 32.0, percent: 38.8 },
  disk: { path: 'C:', used_gb: 120.0, total_gb: 500.0, percent: 24.0 },
};

// Multi-GPU sample: two GPUs with distinct values (intents/hardware.md
// "GPU cards: one card per entry of gpus").
const HW_MULTI_GPU = {
  gpus: [
    {
      name: 'RTX 5080',
      util: 45, temp: 62,
      power: 150.5, power_limit: 250.0,
      fan: 35, clock_gpu: 1800, clock_mem: 9501,
      vram_used: 12288, vram_total: 16384, vram_free: 4096,
    },
    {
      name: 'RTX 4090',
      util: 80, temp: 71,
      power: 320.0, power_limit: 450.0,
      fan: 55, clock_gpu: 2520, clock_mem: 10000,
      vram_used: 22000, vram_total: 24576, vram_free: 2576,
    },
  ],
  cpu: { percent: 60.0, freq_mhz: 4200, cores_physical: 8, cores_logical: 16 },
  ram: { used_gb: 20.0, total_gb: 32.0, percent: 62.5 },
  disk: { path: 'C:', used_gb: 130.0, total_gb: 500.0, percent: 26.0 },
};

// Null-value sample: unavailable sensors are null (fan, clocks, power
// limit, GPU name, CPU frequency) — the page renders `--` for each
// (intents/hardware.md).
const HW_NULL_VALUES = {
  gpus: [{
    name: null,
    util: 10, temp: 48,
    power: 60.0, power_limit: null,
    fan: null, clock_gpu: null, clock_mem: null,
    vram_used: 2048, vram_total: 8192, vram_free: 6144,
  }],
  cpu: { percent: 5.0, freq_mhz: null, cores_physical: 4, cores_logical: 8 },
  ram: { used_gb: 4.0, total_gb: 16.0, percent: 25.0 },
  disk: { path: '/', used_gb: 50.0, total_gb: 250.0, percent: 20.0 },
};

// `gpus: []` sample: no GPU detected — the page hides only the GPU
// cards; CPU/RAM/disk still render.
const HW_NO_GPUS = {
  gpus: [],
  cpu: { percent: 12.0, freq_mhz: 2400, cores_physical: 4, cores_logical: 8 },
  ram: { used_gb: 6.0, total_gb: 16.0, percent: 37.5 },
  disk: { path: '/', used_gb: 90.0, total_gb: 250.0, percent: 36.0 },
};

const defaultResponses = {
  health: DEFAULT_HEALTH,
  props: DEFAULT_PROPS,
  slots: DEFAULT_SLOTS,
  metrics: { ...DEFAULT_METRICS },
  hw: DEFAULT_HW,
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
 * health/props/slots/hw take a full replacement body; metrics takes a
 * map of metric name -> number merged over the defaults.
 */
function makeEndpoints(overrides = {}) {
  const metrics = { ...DEFAULT_METRICS, ...(overrides.metrics ?? {}) };
  return {
    '/health': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.health ?? DEFAULT_HEALTH) },
    '/props': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.props ?? DEFAULT_PROPS) },
    '/slots': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.slots ?? DEFAULT_SLOTS) },
    '/metrics': { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', body: serializeMetrics(metrics) },
    '/hw': { status: 200, contentType: 'application/json', body: JSON.stringify(overrides.hw ?? DEFAULT_HW) },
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
  DEFAULT_HW,
  HW_MULTI_GPU,
  HW_NULL_VALUES,
  HW_NO_GPUS,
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
