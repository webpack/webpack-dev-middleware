import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import express from "express";
import request from "supertest";

import middleware from "../src";

import webpackConfig from "./fixtures/webpack.config";
import getCompiler from "./helpers/getCompiler";

// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

// `cache` and `mime` replaced six flat options. Both spellings work until the
// next major, so what matters is that one shape reaches the middleware however
// it was written, and that the legacy one says so.
describe("the cache and mime option groups", () => {
  /** @type {Record<string, unknown>[]} */
  let instances = [];
  /** @type {string[]} */
  let warnings = [];

  beforeEach(() => {
    warnings = [];
  });

  afterEach((t, done) => {
    const closing = instances;

    instances = [];

    Promise.all(
      closing.map(
        (instance) =>
          new Promise((resolve) => {
            instance.close(resolve);
          }),
      ),
    ).then(() => done());
  });

  /**
   * Plugin mode, so nothing starts watching.
   * @param {import("../src/middleware").Options} options middleware options
   * @returns {import("../src/middleware").API} the middleware instance
   */
  function build(options) {
    const compiler = getCompiler(webpackConfig);
    const real = compiler.getInfrastructureLogger;

    compiler.getInfrastructureLogger = (name) => {
      const logger = real.call(compiler, name);

      return Object.assign(Object.create(logger), {
        warn: (/** @type {string} */ message) => warnings.push(message),
      });
    };

    const instance = middleware(compiler, options, true);

    instances.push(instance);

    return instance;
  }

  describe("the grouped spelling", () => {
    it("is what the middleware reads", () => {
      const { options } = build({
        cache: {
          etag: "strong",
          lastModified: true,
          control: "max-age=0",
          immutable: true,
        },
        mime: { types: { mycustom: "text/x-custom" }, default: "text/plain" },
      }).context;

      assert.deepStrictEqual(options.cache, {
        etag: "strong",
        lastModified: true,
        control: "max-age=0",
        immutable: true,
      });
      assert.deepStrictEqual(options.mime, {
        types: { mycustom: "text/x-custom" },
        default: "text/plain",
      });
    });

    it("says nothing about deprecation", () => {
      build({ cache: { etag: "weak" }, mime: { default: "text/plain" } });

      assert.deepStrictEqual(warnings, []);
    });

    // `control` can be an object, which every response reads — so the
    // middleware holds a copy, as it does of everything else it was given.
    it("is not changed by a caller changing their own `cache.control`", () => {
      const control = { maxAge: 100 };
      const instance = build({ cache: { control } });

      control.maxAge = 999;

      assert.deepStrictEqual(instance.context.options.cache.control, {
        maxAge: 100,
      });
    });

    // What is normalized has to be what a response reads, not only what a test
    // of the normalized options can see.
    it("is what a response is sent with", async () => {
      const compiler = getCompiler({
        ...webpackConfig,
        output: { ...webpackConfig.output, filename: "bundle.unknown" },
      });
      const instance = middleware(compiler, {
        cache: { control: "max-age=123456" },
        mime: { default: "text/x-grouped" },
      });

      instances.push(instance);

      const app = express();

      app.use(instance);

      await new Promise((resolve) => {
        instance.waitUntilValid(resolve);
      });

      const response = await request(app).get("/bundle.unknown");

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["cache-control"], "max-age=123456");
      assert.ok(response.headers["content-type"].includes("text/x-grouped"));
    });

    it("registers its media types on the instance's own table", () => {
      const { mimeTypes } = build({
        mime: { types: { mycustom: "text/x-custom" } },
      }).context;

      assert.strictEqual(mimeTypes.lookup("mycustom"), "text/x-custom");
    });
  });

  describe("the legacy spelling", () => {
    for (const [legacy, value, group, key] of [
      ["etag", "strong", "cache", "etag"],
      ["lastModified", true, "cache", "lastModified"],
      ["cacheControl", "max-age=0", "cache", "control"],
      ["cacheImmutable", true, "cache", "immutable"],
      ["mimeTypes", { mycustom: "text/x-custom" }, "mime", "types"],
      ["mimeTypeDefault", "text/plain", "mime", "default"],
    ]) {
      it(`folds ${legacy} into ${group}.${key}`, () => {
        const { options } = build({ [legacy]: value }).context;

        assert.deepStrictEqual(options[group][key], value);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes(`The '${legacy}' option is deprecated`));
        assert.ok(warnings[0].includes(`Use '${group}.${key}' instead`));
      });
    }

    it("is left on the options object, for anything still reading it", () => {
      // `instance.context.options` is reachable, so folding a name in must not
      // take it away.
      const { options } = build({ etag: "weak" }).context;

      assert.strictEqual(options.etag, "weak");
      assert.strictEqual(options.cache.etag, "weak");
    });
  });

  describe("both spellings at once", () => {
    it("applies the grouped one", () => {
      // The other way round, a migration that sets the new name and forgets to
      // delete the old would silently not apply.
      const { options } = build({
        etag: "weak",
        cache: { etag: "strong" },
      }).context;

      assert.strictEqual(options.cache.etag, "strong");
    });

    it("says which one is winning", () => {
      build({ etag: "weak", cache: { etag: "strong" } });

      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].includes("'cache.etag' is set as well"));
      assert.ok(warnings[0].includes("Remove 'etag'"));
    });
  });

  // Folding happens into a copy rather than into the object it was given. Two
  // middlewares built from one options object would otherwise reach each other
  // through it: the first would leave `cache` populated, and the second would
  // report the legacy name as a conflict with a group the caller never set.
  it("does not fold into the object it was given", () => {
    const shared = { etag: "weak" };

    const first = build(shared);

    assert.strictEqual(shared.cache, undefined);
    assert.strictEqual(first.context.options.cache.etag, "weak");

    warnings = [];

    const second = build(shared);

    assert.strictEqual(second.context.options.cache.etag, "weak");
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes("The 'etag' option is deprecated"));
  });

  it("leaves both groups as objects when neither was given", () => {
    // Everything below the entry point reads `options.cache.x` directly, so an
    // absent group would be a crash rather than a default.
    const { options } = build({}).context;

    assert.deepStrictEqual(options.cache, {});
    assert.deepStrictEqual(options.mime, {});
  });
});
