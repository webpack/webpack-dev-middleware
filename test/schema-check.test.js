import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import middleware from "../src";
import validateOptions from "../src/options.check";

import webpackConfig from "./fixtures/webpack.config";
import getCompiler from "./helpers/getCompiler";

// Suppress unnecessary stats output
// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

// `validation-options.test.js` drives the option corpus through `middleware()`,
// which catches a validator that wrongly *accepts* invalid options. It cannot
// see one that wrongly *rejects* valid options: validation falls back to the
// real schema, which accepts them, so every test still passes while the
// startup cost this validator exists to avoid comes back. These assertions are
// what notices that.
describe("precompiled options validator", () => {
  const valid = [
    ["empty options", {}],
    ["mimeTypes", { mimeTypes: { phtml: ["text/html"] } }],
    ["writeToDisk as a boolean", { writeToDisk: true }],
    ["writeToDisk as a function", { writeToDisk: () => true }],
    ["methods", { methods: ["GET", "HEAD"] }],
    ["headers as an object", { headers: { "X-Custom": "value" } }],
    ["headers as an array", { headers: [{ key: "X-Custom", value: "v" }] }],
    ["headers as a function", { headers: () => ({}) }],
    ["publicPath as a string", { publicPath: "/assets/" }],
    ["publicPath as auto", { publicPath: "auto" }],
    ["stats as a boolean", { stats: false }],
    ["stats as a string", { stats: "minimal" }],
    ["serverSideRender", { serverSideRender: true }],
    ["index as a string", { index: "index.html" }],
    ["etag", { etag: "weak" }],
    ["lastModified", { lastModified: true }],
    ["cacheControl as a number", { cacheControl: 1000 }],
    ["modifyResponseData", { modifyResponseData: () => ({}) }],
  ];

  for (const [name, options] of valid) {
    it(`should accept ${name} without falling back`, () => {
      assert.strictEqual(validateOptions(options), true);
    });
  }

  const invalid = [
    ["an unknown property", { unknownOption: true }],
    ["a wrongly typed option", { writeToDisk: {} }],
    ["a value outside an enum", { etag: "whoops!" }],
    ["a bad publicPath", { publicPath: 1 }],
    ["a non-function where a function is required", { modifyResponseData: 1 }],
    ["a bad mimeTypes", { mimeTypes: "foo" }],
  ];

  for (const [name, options] of invalid) {
    it(`should reject ${name}`, () => {
      assert.strictEqual(validateOptions(options), false);
    });
  }
});

// webpack < 5.106 has neither `compiler.hooks.validate` nor `compiler.validate`'s
// precompiled-check parameter, so the middleware validates directly instead.
// CI installs a newer webpack, so nothing else reaches that fallback.
describe("validation without the validate hook", () => {
  const withoutValidateHook = (compiler) => {
    const hooks = { ...compiler.hooks };

    delete hooks.validate;
    Object.defineProperty(compiler, "hooks", { value: hooks });

    return compiler;
  };

  it("should accept valid options", (t, done) => {
    const compiler = withoutValidateHook(getCompiler(webpackConfig));
    const validateSpy = mock.method(compiler, "validate");
    const instance = middleware(compiler, {});

    // The fallback validated these, not the compiler.
    assert.strictEqual(validateSpy.mock.callCount(), 0);

    instance.waitUntilValid(() => {
      instance.close(done);
    });
  });

  it("should reject invalid options", () => {
    const compiler = withoutValidateHook(getCompiler(webpackConfig));

    assert.throws(
      () => middleware(compiler, { unknownOption: true }),
      /Dev Middleware/,
    );
  });

  // rspack's `compiler.hooks` is a Proxy that throws on reading any hook it
  // doesn't implement, `validate` included, rather than returning undefined.
  it("should not read a missing validate hook", (t, done) => {
    const compiler = getCompiler(webpackConfig);
    const supportedHooks = { ...compiler.hooks };

    delete supportedHooks.validate;

    const hooks = new Proxy(supportedHooks, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !(prop in target)) {
          throw new Error(`Compiler.hooks.${prop} is not supported`);
        }

        return Reflect.get(target, prop, receiver);
      },
    });

    Object.defineProperty(compiler, "hooks", { value: hooks });

    const validateSpy = mock.method(compiler, "validate");
    const instance = middleware(compiler, {});

    assert.strictEqual(validateSpy.mock.callCount(), 0);

    instance.waitUntilValid(() => {
      instance.close(done);
    });
  });
});
