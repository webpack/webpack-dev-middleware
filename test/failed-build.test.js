import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

import connect from "connect";
import request from "supertest";
import webpack from "webpack";

import middleware from "../src";

import webpackConfig from "./fixtures/webpack.config";

// A plugin that fails the build outright: an error the watch callback gets,
// not one in the stats.
const failingPlugin = {
  apply(compiler) {
    compiler.hooks.make.tapAsync("failing", (compilation, callback) => {
      callback(new Error("Build failed outright"));
    });
  },
};

describe("a build that fails outright", () => {
  let instance;

  afterEach((t, done) => {
    if (instance) {
      instance.close(() => done());
      instance = undefined;
    } else {
      done();
    }
  });

  it("calls 'waitUntilValid' callbacks instead of waiting forever", (t, done) => {
    const compiler = webpack({
      ...webpackConfig,
      infrastructureLogging: { level: "none" },
      plugins: [failingPlugin],
    });

    instance = middleware(compiler);
    instance.waitUntilValid((stats) => {
      assert.strictEqual(stats, undefined);
      done();
    });
  });

  it("answers a request instead of leaving it waiting", async () => {
    const compiler = webpack({
      ...webpackConfig,
      infrastructureLogging: { level: "none" },
      plugins: [failingPlugin],
    });

    instance = middleware(compiler);

    const app = connect();

    app.use(instance);

    const response = await request(app).get("/bundle.js");

    assert.strictEqual(response.statusCode, 404);
  });

  it("calls the callbacks of a MultiCompiler's failed build", (t, done) => {
    const compiler = webpack([
      {
        ...webpackConfig,
        infrastructureLogging: { level: "none" },
        plugins: [failingPlugin],
      },
    ]);

    instance = middleware(compiler);
    instance.waitUntilValid((stats) => {
      assert.strictEqual(stats, undefined);
      done();
    });
  });

  it("passes a server-side rendering request on as an error", async () => {
    const compiler = webpack({
      ...webpackConfig,
      infrastructureLogging: { level: "none" },
      plugins: [failingPlugin],
    });

    instance = middleware(compiler, { serverSideRender: true });

    const app = connect();
    const render = mock.fn((req, res) => res.end("rendered"));

    app.use(instance);
    app.use(render);

    const response = await request(app).get("/");

    assert.strictEqual(response.statusCode, 500);
    assert.strictEqual(render.mock.callCount(), 0);
  });

  it("keeps the stats of a build a later 'done' tap fails", (t, done) => {
    const compiler = webpack({
      ...webpackConfig,
      infrastructureLogging: { level: "none" },
    });

    instance = middleware(compiler);
    compiler.hooks.done.tap("throwing", () => {
      throw new Error("A later 'done' tap failed");
    });
    instance.waitUntilValid((stats) => {
      assert.notStrictEqual(stats, undefined);
      done();
    });
  });
});
