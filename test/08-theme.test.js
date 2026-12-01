'use strict';

// M8 — theme: the four options (dark / light / mainframe / system),
// applied via a data-theme attribute + CSS custom-property tokens; the
// 'system' option resolving the OS light/dark preference (dark -> dark,
// light -> light, undetectable -> dark) and following live changes
// while selected; the theme as a config value (precedence URL param >
// localStorage > default, invalid values falling through — including
// the pre-rename names aurora/porcelain); the settings-bar select
// (apply immediately + persist, invalid values ignored); and
// theme-aware chart line/grid stroke colors, re-drawn on theme change
// (intents/theme.md, intents/config.md).
//
// Driven through window.llmvitals, the recording canvas stub, and real
// DOM events — no test waits for a real timer tick
// (intents/architecture.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPage, makeRecordingContext } = require('./helpers/page.js');

const CONFIG_KEY = 'llmvitals.config';
const BASE = 'http://localhost:8080';
const HW_BASE = 'http://localhost:8083';

// The token contract each concrete theme must satisfy
// (intents/theme.md): the background color and the chart line/grid
// colors.
const THEME_TOKENS = {
  dark: { bg: '#0b1020', line: '#38bdf8', grid: '#262e4d' },
  light: { bg: '#f4f5fb', line: '#4f46e5', grid: '#dfe2f0' },
  mainframe: { bg: '#101316', line: '#a3e635', grid: '#272e30' },
};

async function withPage(options, fn) {
  const url = typeof options === 'string' ? options : 'http://localhost/';
  const page = createPage(
    typeof options === 'string' ? { url } : { url, ...options }
  );
  try {
    await fn(page, page.window.llmvitals);
  } finally {
    page.window.llmvitals.stop();
  }
}

function computedVar(page, name) {
  return page.window
    .getComputedStyle(page.window.document.documentElement)
    .getPropertyValue(name)
    .trim();
}

function themeDataAttr(page) {
  return page.window.document.documentElement.getAttribute('data-theme');
}

function themeSelect(page) {
  return page.window.document.getElementById('settings-theme');
}

function storedConfig(page) {
  const raw = page.window.localStorage.getItem(CONFIG_KEY);
  return raw === null ? null : JSON.parse(raw);
}

// A window.matchMedia stub for the 'system' theme (intents/theme.md).
// jsdom has no matchMedia, so the page sees an undetectable preference
// unless a test injects one. State is { dark, light } booleans;
// flip(dark) updates both and fires the change listeners of the
// preference that became active, like a real OS theme change.
function makeMediaStub(initial) {
  const state = { dark: initial.dark, light: initial.light };
  const listeners = { dark: [], light: [] };
  const matchMedia = (query) => {
    const key = query.indexOf('dark') !== -1 ? 'dark' : 'light';
    return {
      get matches() {
        return state[key];
      },
      addEventListener(type, fn) {
        if (type === 'change') listeners[key].push(fn);
      },
      removeEventListener(type, fn) {
        if (type !== 'change') return;
        const i = listeners[key].indexOf(fn);
        if (i !== -1) listeners[key].splice(i, 1);
      },
    };
  };
  return {
    matchMedia,
    flip(dark) {
      state.dark = dark;
      state.light = !dark;
      for (const fn of listeners[dark ? 'dark' : 'light'].slice()) fn();
    },
  };
}

// A recording context that also records strokeStyle assignments, so a
// test can see which color each stroke group was drawn with.
function ctxWithStrokeSpy() {
  const ctx = makeRecordingContext();
  const sets = [];
  let current;
  Object.defineProperty(ctx, 'strokeStyle', {
    get: () => current,
    set: (v) => {
      current = v;
      sets.push(v);
    },
    configurable: true,
  });
  return { ctx, sets };
}

// The page must always boot cleanly, whatever the theme inputs are.
function assertNoPageErrors(page) {
  assert.equal(page.errors.length, 0, `page errors: ${page.errors.join('; ')}`);
  assert.equal(page.rejections.length, 0,
    `page rejections: ${page.rejections.join('; ')}`);
}

// ---------------------------------------------------------------- default

test('theme: a fresh page defaults to system (config, select) and resolves the theme', async () => {
  // jsdom has no matchMedia: undetectable preference -> dark.
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'system');
    assert.equal(themeDataAttr(page), 'dark');
    assert.equal(themeSelect(page).value, 'system');
    assert.equal(computedVar(page, '--bg'), THEME_TOKENS.dark.bg);
  });
});

test('theme: a fresh page with a light OS preference defaults to the light theme', async () => {
  const media = makeMediaStub({ dark: false, light: true });
  await withPage({ matchMedia: media.matchMedia }, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'system');
    assert.equal(themeDataAttr(page), 'light');
    media.flip(true);
    assert.equal(themeDataAttr(page), 'dark', 'the default follows the OS too');
  });
});

test('theme: the select offers the four options with the display labels', async () => {
  await withPage({}, (page) => {
    assertNoPageErrors(page);
    const options = [...themeSelect(page).options].map(
      (o) => [o.value, o.textContent.trim()]
    );
    assert.deepEqual(options, [
      ['dark', 'dark'],
      ['light', 'light'],
      ['mainframe', 'mainframe'],
      ['system', 'system'],
    ]);
  });
});

// ---------------------------------------------------------------- palettes

test('theme: each theme applies its own token set', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    for (const name of ['dark', 'light', 'mainframe']) {
      llmvitals.applyTheme(name);
      assert.equal(themeDataAttr(page), name);
      assert.equal(computedVar(page, '--bg'), THEME_TOKENS[name].bg, name + ' --bg');
      assert.equal(computedVar(page, '--chart-line'), THEME_TOKENS[name].line, name + ' --chart-line');
      assert.equal(computedVar(page, '--chart-grid'), THEME_TOKENS[name].grid, name + ' --chart-grid');
    }
  });
});

// ------------------------------------------------------------- validation

test('theme: parseTheme accepts the four names and rejects everything else', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    for (const name of ['dark', 'light', 'mainframe', 'system']) {
      assert.equal(llmvitals.parseTheme(name), name);
    }
    // The pre-rename names are invalid values, not aliases
    // (intents/theme.md "Validation").
    for (const bad of ['bogus', 'Dark', 'Aurora', 'System', 'aurora', 'porcelain', '', null, undefined, 42, ['dark']]) {
      assert.equal(llmvitals.parseTheme(bad), null, `parseTheme(${JSON.stringify(bad)})`);
    }
  });
});

// ---------------------------------------------------------- URL parameter

test('theme: the ?theme= URL parameter selects the theme', async () => {
  for (const name of ['dark', 'light', 'mainframe']) {
    await withPage(`http://localhost/?theme=${name}`, (page, llmvitals) => {
      assertNoPageErrors(page);
      assert.equal(themeDataAttr(page), name);
      assert.equal(llmvitals.config.theme, name);
    });
  }
});

test('theme: an invalid or empty ?theme= falls back to the default', async () => {
  for (const suffix of ['?theme=bogus', '?theme=Dark', '?theme=aurora', '?theme=porcelain', '?theme=']) {
    await withPage(`http://localhost/${suffix}`, (page, llmvitals) => {
      assertNoPageErrors(page);
      // Default is 'system'; undetectable in plain jsdom -> dark.
      assert.equal(themeDataAttr(page), 'dark', suffix);
      assert.equal(llmvitals.config.theme, 'system', suffix);
    });
  }
});

// --------------------------------------------------------------- system

test('theme: ?theme=system stores system in config and applies the resolved theme', async () => {
  // jsdom has no matchMedia: undetectable preference -> dark.
  await withPage('http://localhost/?theme=system', (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'system');
    assert.equal(themeDataAttr(page), 'dark');
    assert.equal(themeSelect(page).value, 'system');
  });
});

test('theme: resolveSystemTheme maps the OS preference (pure)', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    // Undetectable: no matchMedia at all (plain jsdom).
    assert.equal(llmvitals.resolveSystemTheme(page.window), 'dark');
    // Undetectable: matchMedia exists but neither preference matches.
    const neither = makeMediaStub({ dark: false, light: false });
    assert.equal(
      llmvitals.resolveSystemTheme({ matchMedia: neither.matchMedia }), 'dark'
    );
    // Contradictory (both match): dark is checked first and wins.
    const both = makeMediaStub({ dark: true, light: true });
    assert.equal(
      llmvitals.resolveSystemTheme({ matchMedia: both.matchMedia }), 'dark'
    );
    // The two resolvable mappings.
    const dark = makeMediaStub({ dark: true, light: false });
    assert.equal(llmvitals.resolveSystemTheme({ matchMedia: dark.matchMedia }), 'dark');
    const light = makeMediaStub({ dark: false, light: true });
    assert.equal(llmvitals.resolveSystemTheme({ matchMedia: light.matchMedia }), 'light');
  });
});

test('theme: ?theme=system resolves to dark / light per the OS preference', async () => {
  const darkMedia = makeMediaStub({ dark: true, light: false });
  await withPage(
    { url: 'http://localhost/?theme=system', matchMedia: darkMedia.matchMedia },
    (page, llmvitals) => {
      assertNoPageErrors(page);
      assert.equal(llmvitals.config.theme, 'system');
      assert.equal(themeDataAttr(page), 'dark');
    }
  );
  const lightMedia = makeMediaStub({ dark: false, light: true });
  await withPage(
    { url: 'http://localhost/?theme=system', matchMedia: lightMedia.matchMedia },
    (page, llmvitals) => {
      assertNoPageErrors(page);
      assert.equal(llmvitals.config.theme, 'system');
      assert.equal(themeDataAttr(page), 'light');
    }
  );
});

test('theme: system follows an OS preference change while selected', async () => {
  const media = makeMediaStub({ dark: true, light: false });
  await withPage(
    { url: 'http://localhost/?theme=system', matchMedia: media.matchMedia },
    (page) => {
      assertNoPageErrors(page);
      assert.equal(themeDataAttr(page), 'dark');
      media.flip(false);
      assert.equal(themeDataAttr(page), 'light', 'follows a flip to light');
      media.flip(true);
      assert.equal(themeDataAttr(page), 'dark', 'follows a flip back to dark');
    }
  );
});

test('theme: choosing a concrete theme detaches the OS follow', async () => {
  const media = makeMediaStub({ dark: true, light: false });
  await withPage(
    { url: 'http://localhost/?theme=system', matchMedia: media.matchMedia },
    (page) => {
      assertNoPageErrors(page);
      const select = themeSelect(page);
      select.value = 'mainframe';
      select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
      assert.equal(themeDataAttr(page), 'mainframe');
      media.flip(false);
      assert.equal(themeDataAttr(page), 'mainframe', 'no longer following');
    }
  );
});

// ------------------------------------------------------------ precedence

test('theme: precedence is URL param > localStorage > default', async () => {
  const storedLight = JSON.stringify({
    server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'light',
  });
  // Valid URL param wins over a valid stored value.
  await withPage({
    url: 'http://localhost/?theme=mainframe',
    storage: { [CONFIG_KEY]: storedLight },
  }, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'mainframe');
  });
  // An invalid URL param falls through to the stored value.
  await withPage({
    url: 'http://localhost/?theme=bogus',
    storage: { [CONFIG_KEY]: storedLight },
  }, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'light');
  });
  // A stored 'system' value survives a load and resolves per the
  // preference (plain jsdom: undetectable -> dark).
  const storedSystem = JSON.stringify({
    server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'system',
  });
  await withPage({
    url: 'http://localhost/?theme=bogus',
    storage: { [CONFIG_KEY]: storedSystem },
  }, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'system');
    assert.equal(themeDataAttr(page), 'dark');
  });
});

test('theme: a corrupted stored config falls back to the default, never throws', async () => {
  for (const corrupted of ['not json', '"just a string"', '[1, 2]', 'null']) {
    await withPage({ storage: { [CONFIG_KEY]: corrupted } }, (page, llmvitals) => {
      assertNoPageErrors(page);
      assert.equal(llmvitals.config.theme, 'system', `stored=${corrupted}`);
      assert.equal(themeDataAttr(page), 'dark', `stored=${corrupted}`);
    });
  }
});

test('theme: a stored invalid theme value falls through to the default', async () => {
  await withPage({
    storage: { [CONFIG_KEY]: JSON.stringify({ theme: 'nope' }) },
  }, (page, llmvitals) => {
    assertNoPageErrors(page);
    assert.equal(llmvitals.config.theme, 'system');
  });
});

// -------------------------------------------------------- settings select

test('theme: changing the select applies immediately and persists', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    for (const name of ['light', 'mainframe', 'dark']) {
      const select = themeSelect(page);
      select.value = name;
      select.dispatchEvent(
        new page.window.Event('change', { bubbles: true })
      );
      assert.equal(themeDataAttr(page), name, `applied immediately: ${name}`);
      assert.equal(llmvitals.config.theme, name, `config updated: ${name}`);
      assert.equal(storedConfig(page).theme, name, `persisted: ${name}`);
      assert.equal(select.value, name, `select keeps ${name}`);
    }
  });
});

test('theme: choosing system from the select resolves, applies, and persists', async () => {
  const media = makeMediaStub({ dark: false, light: true });
  await withPage({ matchMedia: media.matchMedia }, (page, llmvitals) => {
    assertNoPageErrors(page);
    const select = themeSelect(page);
    select.value = 'system';
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    assert.equal(llmvitals.config.theme, 'system', 'config updated');
    assert.equal(storedConfig(page).theme, 'system', 'persisted');
    assert.equal(themeDataAttr(page), 'light', 'resolved theme applied');
    assert.equal(select.value, 'system', 'select keeps system');
    media.flip(true);
    assert.equal(themeDataAttr(page), 'dark', 'follows after selection');
  });
});

test('theme: an invalid select value is ignored (current kept, select reset)', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    const select = themeSelect(page);
    // A valid change first, so there is persisted state to protect.
    select.value = 'light';
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    // An invalid (tampered) value: the current theme is kept, the
    // select is reset, and nothing is re-persisted.
    select.value = ''; // no option matches -> the select holds ''
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    assert.equal(llmvitals.config.theme, 'light');
    assert.equal(themeDataAttr(page), 'light');
    assert.equal(select.value, 'light', 'select reset to the effective theme');
    assert.equal(storedConfig(page).theme, 'light');
  });
});

test('theme: the save button persists the current theme with the config', async () => {
  await withPage({}, (page) => {
    assertNoPageErrors(page);
    const select = themeSelect(page);
    select.value = 'mainframe';
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    page.window.document.getElementById('settings-save').click();
    assert.deepEqual(storedConfig(page), {
      server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'mainframe',
    });
  });
});

test('theme: the save button persists a system theme with the config', async () => {
  await withPage({}, (page) => {
    assertNoPageErrors(page);
    const select = themeSelect(page);
    select.value = 'system';
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    page.window.document.getElementById('settings-save').click();
    assert.deepEqual(storedConfig(page), {
      server: BASE, hw: HW_BASE, pollMs: 1000, theme: 'system',
    });
  });
});

// ------------------------------------------------------------- chart colors

test('theme: drawLineChart strokes with the theme line/grid colors', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    for (const name of ['dark', 'light', 'mainframe']) {
      llmvitals.applyTheme(name);
      const expected = THEME_TOKENS[name];
      // Grid chart: gridline color first, line color last.
      const withGrid = ctxWithStrokeSpy();
      llmvitals.drawLineChart(withGrid.ctx, [1, 2, 3], 100, 40, true);
      assert.equal(withGrid.sets[0], expected.grid, `${name} grid color`);
      assert.equal(withGrid.sets[withGrid.sets.length - 1], expected.line,
        `${name} line color`);
      // No grid: only the line color is set.
      const noGrid = ctxWithStrokeSpy();
      llmvitals.drawLineChart(noGrid.ctx, [1, 2, 3], 100, 40, false);
      assert.deepEqual(noGrid.sets, [expected.line], `${name} no-grid color`);
    }
  });
});

test('theme: an empty series sets no stroke color and strokes nothing', async () => {
  await withPage({}, (page, llmvitals) => {
    assertNoPageErrors(page);
    const { ctx, sets } = ctxWithStrokeSpy();
    llmvitals.drawLineChart(ctx, [], 100, 40, true);
    assert.deepEqual(sets, []);
    assert.equal(ctx.calls.filter((c) => c.name === 'stroke').length, 0);
  });
});
