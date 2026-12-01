'use strict';

// jsdom page harness for llmvitals.
//
// Loads the real index.html, installs stubs (fetch, canvas 2D context)
// BEFORE any page script runs, then evaluates the page's inline <script>
// contents in the page context. Page script errors and unhandled
// rejections are captured and must be surfaced as test failures — they
// are never swallowed.
//
// See intents/architecture.md ("Testability rules").

const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const DEFAULT_INDEX = path.join(__dirname, '..', '..', 'index.html');

// 2D-context methods the page may call; all are recorded, none are
// implemented. jsdom has no canvas implementation, so this stub is what
// makes chart tests possible: they assert on the recorded draw calls.
const CANVAS_2D_METHODS = [
  'clearRect', 'fillRect', 'strokeRect',
  'beginPath', 'closePath',
  'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse', 'rect',
  'fill', 'stroke', 'clip',
  'fillText', 'strokeText', 'measureText',
  'translate', 'rotate', 'scale', 'setTransform', 'resetTransform',
  'save', 'restore', 'setLineDash', 'getLineDash',
  'createLinearGradient', 'createRadialGradient', 'createPattern',
];

function makeRecordingContext() {
  const calls = [];
  const ctx = { calls };
  for (const name of CANVAS_2D_METHODS) {
    ctx[name] = (...args) => {
      calls.push({ name, args });
      if (name === 'measureText') return { width: 0 };
      if (name === 'createLinearGradient' || name === 'createRadialGradient') {
        return { addColorStop() {} };
      }
      if (name === 'createPattern') return {};
      if (name === 'getLineDash') return [];
      return undefined;
    };
  }
  return ctx;
}

/**
 * Extract the page's inline <script> contents from an index.html string.
 * The page contract is exactly one inline <script> block (no external
 * scripts); this extractor is shared by the tests and `npm run lint`
 * and must stay stable as index.html grows.
 *
 * @param {string} html full contents of index.html
 * @returns {string} the inline script source
 */
function extractPageScript(html) {
  const doc = new JSDOM(html).window.document;
  const inline = [...doc.querySelectorAll('script')].filter((s) => !s.src);
  if (inline.length !== 1) {
    throw new Error(
      `expected exactly one inline <script> in index.html, found ${inline.length}`
    );
  }
  return inline[0].textContent;
}

/**
 * Read index.html from disk and return its inline script source.
 * @param {string} [indexPath] path to index.html (default: repo root)
 * @returns {string}
 */
function readPageScript(indexPath = DEFAULT_INDEX) {
  const html = fs.readFileSync(path.resolve(indexPath), 'utf8');
  return extractPageScript(html);
}

/**
 * Load index.html in jsdom and run its page script with stubs installed.
 *
 * @param {object} [options]
 * @param {string} [options.html] page HTML (default: read the repo's index.html)
 * @param {string} [options.htmlPath] path to read page HTML from
 * @param {string} [options.url] document URL (default: http://localhost/)
 * @param {object} [options.storage] entries to pre-set on
 *   window.localStorage (key -> value string) before the page script
 *   runs — for testing fresh loads with persisted state
 * @param {function} [options.matchMedia] `window.matchMedia`
 *   implementation installed before the page script runs — jsdom has
 *   none, so tests of the `system` theme (intents/theme.md) inject a
 *   stub here; without one the page sees an undetectable preference
 * @param {string} [options.extraScript] extra script to run after the page script
 * @returns {{
 *   window: object, document: object, title: string,
 *   errors: Error[], rejections: *, fetchStub: object,
 *   canvasContexts: object[]
 * }}
 */
function createPage(options = {}) {
  const html =
    options.html ??
    fs.readFileSync(
      path.resolve(options.htmlPath ?? DEFAULT_INDEX),
      'utf8'
    );
  // runScripts: 'outside-only' makes window.eval run in the jsdom window
  // context (document, window, and the stubs installed above are visible
  // to page code; Node globals are not). Scripts do not auto-run; the
  // loop below still evaluates them manually, after the stubs exist.
  const dom = new JSDOM(html, {
    url: options.url ?? 'http://localhost/',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const window = dom.window;
  const page = {
    window,
    document: window.document,
    title: window.document.title,
    errors: [],
    rejections: [],
    canvasContexts: [],
  };

  // --- canvas 2D stub (installed before any page script runs) -----------
  window.HTMLCanvasElement.prototype.getContext = function getContext(type) {
    if (type !== '2d') return null;
    if (!this.__llmvitals_ctx) {
      this.__llmvitals_ctx = makeRecordingContext();
      page.canvasContexts.push(this.__llmvitals_ctx);
    }
    return this.__llmvitals_ctx;
  };

  // --- non-retaining timers ---------------------------------------------
  // jsdom window timers keep the node process alive even after the tests
  // finish (the harness never closes windows itself). Replace them with
  // unref'd node timers so page-created intervals can fire while a test is
  // running but can never block process exit.
  for (const [fn, nodeFn] of [
    ['setTimeout', setTimeout],
    ['setInterval', setInterval],
    ['clearTimeout', clearTimeout],
    ['clearInterval', clearInterval],
  ]) {
    window[fn] = (...args) => {
      const handle = nodeFn(...args);
      if (handle && typeof handle.unref === 'function') handle.unref();
      return handle;
    };
  }

  // --- pre-seeded localStorage (before any page script runs) ------------
  if (options.storage) {
    for (const [key, value] of Object.entries(options.storage)) {
      window.localStorage.setItem(key, value);
    }
  }

  // --- matchMedia stub (jsdom has none; the 'system' theme tests
  // inject one — intents/theme.md, intents/architecture.md) ----------
  if (typeof options.matchMedia === 'function') {
    window.matchMedia = options.matchMedia;
  }

  // --- fetch stub: map of URL -> handler(url) -> Response|Promise -------
  page.fetchStub = {
    handlers: new Map(),
    calls: [],
    set(url, handler) {
      page.fetchStub.handlers.set(String(url), handler);
      return page.fetchStub;
    },
    get(url) {
      return page.fetchStub.handlers.get(String(url));
    },
  };
  window.fetch = (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    page.fetchStub.calls.push(url);
    const handler = page.fetchStub.handlers.get(url);
    if (!handler) {
      return Promise.reject(new Error(`fetch stub: no handler for ${url}`));
    }
    return Promise.resolve(handler(url, init));
  };

  // --- capture unhandled page rejections --------------------------------
  window.addEventListener('unhandledrejection', (event) => {
    page.rejections.push(event.reason);
  });

  // --- run the page script, then any extra test script ------------------
  // Errors are captured, not swallowed: callers (tests) must assert
  // page.errors is empty.
  const scripts = [...window.document.querySelectorAll('script')].filter(
    (s) => !s.src
  );
  for (const scriptEl of scripts) {
    try {
      window.eval(scriptEl.textContent);
    } catch (err) {
      page.errors.push(err);
    }
  }
  if (options.extraScript) {
    try {
      window.eval(options.extraScript);
    } catch (err) {
      page.errors.push(err);
    }
  }

  return page;
}

module.exports = {
  createPage,
  extractPageScript,
  readPageScript,
  makeRecordingContext,
  CANVAS_2D_METHODS,
};
