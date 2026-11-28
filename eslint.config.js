'use strict';

// Minimal ESLint flat config for the *extracted* page script.
//
// `npm run lint` extracts index.html's inline <script> with the same
// extractor the tests use (test/helpers/page.js) and lints that source
// with this config — not the HTML file itself. The page is a single
// plain <script> block (no modules), so sourceType is "script" with
// browser globals. See intents/architecture.md.

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.browser,
      },
    },
  },
];
