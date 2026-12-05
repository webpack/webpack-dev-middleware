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
  {
    // The declarations in `types/` are generated from these, and a `@typedef`
    // alias is part of them where an `@import` is not: moving one over would
    // take a name such as `Compiler` out of the published types.
    files: ["src/**/*", "client-src/**/*"],
    rules: {
      "webpack/prefer-import-tag": "off",
    },
  },
]);
