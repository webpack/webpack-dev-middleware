import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import middleware from "../../src/middleware.js";

describe("ready", () => {
  it("should call callback if state is true", () => {
    const cb = mock.fn();
    const context = {
      state: true,
      stats: "stats",
    };
    middleware.ready(context, cb);

    assert.strictEqual(cb.mock.callCount(), 1);
    assert.deepStrictEqual(cb.mock.calls[0].arguments, ["stats"]);
  });

  it("should save callback and log req.url if state is false with req.url set", () => {
    const cb = mock.fn();
    const context = {
      state: false,
      stats: "stats",
      logger: {
        info: mock.fn(),
      },
      callbacks: [],
    };
    const req = {
      url: "url",
    };
    middleware.ready(context, cb, req);

    assert.strictEqual(cb.mock.callCount(), 0);
    assert.strictEqual(context.logger.info.mock.callCount(), 1);
    assert.deepStrictEqual(context.logger.info.mock.calls[0].arguments, [
      "wait until bundle finished: url",
    ]);
    assert.deepStrictEqual(context.callbacks, [cb]);
  });

  it("should save callback and log callback.name if state is false with req.url not set", () => {
    let isCalled = false;
    const callback = () => {
      isCalled = true;
    };
    const context = {
      state: false,
      stats: "stats",
      logger: {
        info: mock.fn(),
      },
      callbacks: [],
    };
    middleware.ready(context, callback);

    assert.strictEqual(isCalled, false);
    assert.strictEqual(context.logger.info.mock.callCount(), 1);
    assert.deepStrictEqual(context.logger.info.mock.calls[0].arguments, [
      "wait until bundle finished: callback",
    ]);
    assert.deepStrictEqual(context.callbacks, [callback]);
  });
});
