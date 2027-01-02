import { defineConfig, globalIgnores } from "eslint/config";
import configs from "eslint-config-webpack/configs.js";

export default defineConfig([
  globalIgnores([
    "client/**/*",
    "examples/**/*",
    "src/options.check.js",
    // Written by changesets, release by release.
    "CHANGELOG.md",
  ]),
  {
    extends: [configs["node-recommended-dirty"]],
    ignores: ["client-src/**/*"],
  },
  {
    // Use `unknown` or an exact type instead of `any`
    files: ["**/*.{js,mjs}"],
    rules: {
      "jsdoc/reject-any-type": "error",
    },
  },
  {
    files: ["test/**/*.js"],
    rules: {
      "id-length": "off",
      "jsdoc/require-jsdoc": "off",
      // Each scenario of a loop is a test, and they share the variables which
      // hooks set.
      "no-loop-func": "off",
      // Some tests need what only a later Node.js has, and run only there.
      "n/no-unsupported-features/node-builtins": "off",
      // A framework or a platform without the feature has no test for it.
      "node-test/no-conditional-tests": "off",
      // Asking twice, for the same answer, is what these test.
      "node-test/no-duplicate-assertions": "off",
      // Not throwing is all some tests are about.
      "node-test/no-useless-assertion": "off",
      // Enabled by a hook, the timers are advanced by the tests.
      "node-test/require-mock-timers-advance": "off",
      // The test context of the Jest wrapper, for Node.js 20, has neither.
      "node-test/prefer-context-mock": "off",
      "node-test/prefer-test-context-assert": "off",
    },
  },
  {
    // The environment variables `test/helpers/runner.js` reads
    files: ["test/logging.test.js"],
    rules: {
      camelcase: ["error", { properties: "never" }],
    },
  },
  {
    // `page.evaluate()` callbacks run in the browser, and proving that it does
    // nothing takes waiting.
    files: ["test/e2e/**/*.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        Element: "readonly",
        EventSource: "readonly",
        getComputedStyle: "readonly",
        KeyboardEvent: "readonly",
        MutationObserver: "readonly",
        window: "readonly",
      },
    },
    rules: {
      "node-test/no-sleep-in-test": "off",
    },
  },
  {
    files: ["test/helpers/runner.js"],
    rules: {
      "n/hashbang": "off",
    },
  },
  {
    // `@changesets/get-github-info` is ESM-only and ships an `exports` map with
    // no `main`, which the import resolver cannot follow. Node resolves it.
    files: [".changeset/changelog-generator.mjs"],
    rules: {
      "import/no-unresolved": "off",
    },
  },
  {
    // TypeScript reads its configuration as JSON with comments.
    files: ["tsconfig*.json"],
    language: "json/jsonc",
  },
  {
    files: ["**/*.md"],
    rules: {
      // GitHub's alerts, `> [!WARNING]` and the like, read as label references.
      "markdown/no-missing-label-refs": [
        "error",
        {
          allowLabels: ["!NOTE", "!TIP", "!IMPORTANT", "!WARNING", "!CAUTION"],
        },
      ],
    },
  },
  {
    // How a page served over plain HTTP resolves the endpoint is what these
    // test, so the urls are HTTP on purpose.
    files: ["test/client-socket-url.test.js"],
    rules: {
      "unicorn/prefer-https": "off",
    },
  },
  {
    files: ["client-src/**/*"],
    extends: [configs["browser-outdated-recommended-module"]],
    rules: {
      // Function declarations are hoisted; allow referencing them ahead of
      // their definition for readability.
      "no-use-before-define": ["error", { functions: false }],
    },
  },
]);
