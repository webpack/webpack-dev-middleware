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

  afterEach((done) => {
    if (instance) {
      instance.close(() => done());
      instance = undefined;
    } else {
      done();
    }
  });

  it("calls 'waitUntilValid' callbacks instead of waiting forever", (done) => {
    const compiler = webpack({
      ...webpackConfig,
      infrastructureLogging: { level: "none" },
      plugins: [failingPlugin],
    });

    instance = middleware(compiler);
    instance.waitUntilValid((stats) => {
      expect(stats).toBeUndefined();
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

    expect(response.statusCode).toBe(404);
  });

  it("calls the callbacks of a MultiCompiler's failed build", (done) => {
    const compiler = webpack([
      {
        ...webpackConfig,
        infrastructureLogging: { level: "none" },
        plugins: [failingPlugin],
      },
    ]);

    instance = middleware(compiler);
    instance.waitUntilValid((stats) => {
      expect(stats).toBeUndefined();
      done();
    });
  });
});
