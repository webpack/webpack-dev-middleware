import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import middleware from "../src";

import webpackArrayConfig from "./fixtures/webpack.array.config";
import webpackConfig from "./fixtures/webpack.config";
import getCompiler from "./helpers/getCompiler";

// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

// When used as a plugin (`isPlugin = true`) the host (webpack-cli,
// webpack-dev-server, etc.) owns `compiler.watch()`, so the middleware has no
// `watching` of its own
describe("plugin mode", () => {
  describe("invalidate method", () => {
    it("should invalidate the watching owned by the host", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      const watching = compiler.watch({}, () => {});
      const instance = middleware(compiler, {}, true);
      const invalidateSpy = mock.method(watching, "invalidate");

      instance.waitUntilValid(() => {
        instance.invalidate();

        assert.strictEqual(invalidateSpy.mock.callCount(), 1);

        watching.close(done);
      });
    });

    it("should call the callback after the host's rebuild finishes", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      const watching = compiler.watch({}, () => {});
      const instance = middleware(compiler, {}, true);

      instance.waitUntilValid(() => {
        instance.invalidate(() => {
          assert.strictEqual(instance.context.state, true);

          watching.close(done);
        });
      });
    });

    it("should invalidate the host's watching for a MultiCompiler", (t, done) => {
      const compiler = getCompiler(webpackArrayConfig);
      const watching = compiler.watch({}, () => {});
      const instance = middleware(compiler, {}, true);
      const invalidateSpy = mock.method(watching, "invalidate");
      const childSpies = compiler.compilers.map((childCompiler) =>
        mock.method(childCompiler.watching, "invalidate"),
      );

      instance.waitUntilValid(() => {
        instance.invalidate();

        assert.strictEqual(invalidateSpy.mock.callCount(), 1);
        // The `MultiCompiler`'s own watching propagates to every child, so
        // each is invalidated exactly once — the fallback loop must not run
        // as well and invalidate them a second time.
        for (const childSpy of childSpies) {
          assert.strictEqual(childSpy.mock.callCount(), 1);
        }

        watching.close(done);
      });
    });

    it("should invalidate each child's watching when a MultiCompiler has none", (t, done) => {
      const compiler = getCompiler(webpackArrayConfig);
      const watching = compiler.watch({}, () => {});
      const instance = middleware(compiler, {}, true);
      const childSpies = compiler.compilers.map((childCompiler) =>
        mock.method(childCompiler.watching, "invalidate"),
      );

      instance.waitUntilValid(() => {
        // `MultiCompiler` only exposes `watching` since webpack 5.109; on
        // older versions it lives on each child alone.
        const ownWatching = compiler.watching;

        compiler.watching = undefined;

        instance.invalidate();

        for (const childSpy of childSpies) {
          assert.strictEqual(childSpy.mock.callCount(), 1);
        }

        compiler.watching = ownWatching;

        watching.close(done);
      });
    });

    it("should call the callback when there is nothing to invalidate", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      const instance = middleware(compiler, {}, true);

      mock.method(instance.context.logger, "warn", () => {});

      // `close` completes its callback on the same no-op path. Without this,
      // `ready` queues the callback against a build that will never run.
      instance.invalidate((stats) => {
        // No build ran, so there are no stats to report.
        assert.strictEqual(stats, undefined);

        done();
      });
    });

    it("should warn when a MultiCompiler has no watching anywhere", () => {
      const compiler = getCompiler(webpackArrayConfig);
      const instance = middleware(compiler, {}, true);
      const warnSpy = mock.method(instance.context.logger, "warn", () => {});

      assert.doesNotThrow(() => {
        instance.invalidate();
      });
      assert.strictEqual(warnSpy.mock.callCount(), 1);
    });

    it("should not throw and warn when the host is not watching", (t) => {
      const compiler = getCompiler(webpackConfig);
      const instance = middleware(compiler, {}, true);
      const warnSpy = mock.method(instance.context.logger, "warn", () => {});

      assert.doesNotThrow(() => {
        instance.invalidate();
      });
      assert.strictEqual(warnSpy.mock.callCount(), 1);
      t.assert.snapshot(warnSpy.mock.calls[0].arguments[0]);
    });
  });

  describe("close method", () => {
    it("should not throw and call the callback when the host is not watching", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      const instance = middleware(compiler, {}, true);
      const warnSpy = mock.method(instance.context.logger, "warn", () => {});

      instance.close((error) => {
        assert.strictEqual(error, null);
        assert.strictEqual(warnSpy.mock.callCount(), 1);
        t.assert.snapshot(warnSpy.mock.calls[0].arguments[0]);

        done();
      });
    });

    it("should not close the watching owned by the host", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      const watching = compiler.watch({}, () => {});
      const instance = middleware(compiler, {}, true);
      const warnSpy = mock.method(instance.context.logger, "warn", () => {});

      instance.waitUntilValid(() => {
        instance.close((error) => {
          assert.strictEqual(error, null);
          assert.strictEqual(watching.closed, false);
          assert.strictEqual(warnSpy.mock.callCount(), 1);
          t.assert.snapshot(warnSpy.mock.calls[0].arguments[0]);

          watching.close(done);
        });
      });
    });
  });

  describe("compiler shutdown", () => {
    it("should close its own hot transport when the host closes the compiler", (t, done) => {
      const compiler = getCompiler(webpackConfig);
      compiler.watch({}, () => {});
      const instance = middleware(compiler, { hot: true }, true);
      const hotCloseSpy = mock.method(instance.context.hot, "close");

      instance.waitUntilValid(() => {
        compiler.close((error) => {
          assert.strictEqual(error, null);
          assert.strictEqual(hotCloseSpy.mock.callCount(), 1);
          assert.strictEqual(instance.context.hot, undefined);

          done();
        });
      });
    });

    it("should close its own hot transport when the host closes a multi compiler", (t, done) => {
      const compiler = getCompiler(webpackArrayConfig);
      compiler.watch({}, () => {});
      const instance = middleware(compiler, { hot: true }, true);
      const hotCloseSpy = mock.method(instance.context.hot, "close");

      instance.waitUntilValid(() => {
        compiler.close((error) => {
          assert.strictEqual(error, null);
          assert.strictEqual(hotCloseSpy.mock.callCount(), 1);
          assert.strictEqual(instance.context.hot, undefined);

          done();
        });
      });
    });

    it("should close its own hot transport through the children on webpack without `MultiCompiler.hooks.shutdown`", (t, done) => {
      const compiler = getCompiler(webpackArrayConfig);
      // An older webpack: the same compiler, minus the hook.
      const { shutdown, ...hooks } = compiler.hooks;
      const olderCompiler = Object.create(compiler, {
        hooks: { value: hooks },
      });
      compiler.watch({}, () => {});
      const instance = middleware(olderCompiler, { hot: true }, true);
      const hotCloseSpy = mock.method(instance.context.hot, "close");

      instance.waitUntilValid(() => {
        compiler.close((error) => {
          assert.strictEqual(error, null);
          assert.notStrictEqual(shutdown, undefined);
          assert.strictEqual(hotCloseSpy.mock.callCount(), 1);
          assert.strictEqual(instance.context.hot, undefined);

          done();
        });
      });
    });
  });
});
