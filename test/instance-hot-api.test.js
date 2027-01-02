import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

import middleware from "../src";

import webpackConfig from "./fixtures/webpack.config";
import getCompiler from "./helpers/getCompiler";

// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

// The middleware hands `onConnect` and `handleUpgrade` through to the hot
// instance, and answers for itself when there is none — a server calling
// either with `hot` off should get a no-op, not a crash.
describe("the hot API on the middleware instance", () => {
  /** @type {Record<string, unknown>[]} */
  let instances = [];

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
   * Plugin mode, so the host owns the watching and none is started here.
   * @param {import("../src/middleware").Options=} options middleware options
   * @returns {import("../src/middleware").API} the middleware instance
   */
  function build(options = {}) {
    const instance = middleware(getCompiler(webpackConfig), options, true);

    instances.push(instance);

    return instance;
  }

  describe("with hot enabled", () => {
    it("passes onConnect through to the endpoint", () => {
      const instance = build({ hot: true });
      const onConnect = mock.method(instance.context.hot, "onConnect");
      const listener = () => {};

      instance.onConnect(listener);

      assert.deepStrictEqual(onConnect.mock.calls[0].arguments, [listener]);
    });

    it("passes handleUpgrade through and returns what it says", () => {
      const instance = build({ hot: true });
      const handleUpgrade = mock.method(
        instance.context.hot,
        "handleUpgrade",
        () => true,
      );
      const req = {};
      const socket = {};
      const head = Buffer.alloc(0);

      assert.strictEqual(instance.handleUpgrade(req, socket, head), true);
      assert.deepStrictEqual(handleUpgrade.mock.calls[0].arguments, [
        req,
        socket,
        head,
      ]);
    });

    it("says false for an upgrade the endpoint does not want", () => {
      const instance = build({ hot: true });

      mock.method(instance.context.hot, "handleUpgrade", () => false);

      assert.strictEqual(
        instance.handleUpgrade({}, {}, Buffer.alloc(0)),
        false,
      );
    });

    // What a server measures itself goes on the stream through here —
    // `ProgressPlugin` being the one the middleware used to apply for you.
    it("passes a payload of your own through to the endpoint", () => {
      const instance = build({ hot: true });
      const publish = mock.method(instance.context.hot, "publish");
      const payload = { action: "progress", percent: 42, message: "building" };

      instance.publish(payload);

      assert.deepStrictEqual(publish.mock.calls[0].arguments, [payload]);
    });

    // A payload of someone else's carries whatever they measured, not a
    // subset this middleware approved. webpack-dev-server's progress plugin
    // reports which plugin a tick came from, and a `subscribe` handler is
    // what reads it — so the keys travel untouched rather than being typed
    // or filtered down to the ones the bundled client happens to render.
    it("does not pick over the keys of a payload of your own", () => {
      const instance = build({ hot: true });
      const publish = mock.method(instance.context.hot, "publish");
      const payload = {
        action: "progress",
        percent: 42,
        message: "building",
        pluginName: "ProgressPlugin",
        anything: { nested: true },
      };

      instance.publish(payload);

      assert.deepStrictEqual(publish.mock.calls[0].arguments, [payload]);
    });

    // Answering one connection: a server refusing a client has to be able to
    // say why, and it cannot do that by writing to the client itself — a
    // WebSocket client and an event-stream client are not the same kind of
    // object, and a `ServerResponse` has no `send`, so the message would
    // silently never arrive.
    it("publishes to a single client", () => {
      const instance = build({ hot: true });
      // Mocked rather than spied through: the real one writes to the client,
      // and this one is a stand-in rather than a connection.
      const publish = mock.method(instance.context.hot, "publish", () => {});
      const client = { marker: "one client" };
      const payload = { action: "error", message: "not allowed" };

      instance.publish(payload, client);

      assert.deepStrictEqual(publish.mock.calls[0].arguments, [
        payload,
        client,
      ]);
    });

    // A message meant for one connection must not reach every other because
    // its client was missing.
    it("takes a client given as undefined as one client, not every one", () => {
      const instance = build({ hot: true });
      const publish = mock.method(instance.context.hot, "publish", () => {});
      const payload = { action: "error", message: "not allowed" };

      instance.publish(payload, undefined);

      assert.deepStrictEqual(publish.mock.calls[0].arguments, [
        payload,
        undefined,
      ]);
      assert.strictEqual(publish.mock.calls[0].arguments.length, 2);
    });

    it("still publishes to a single client through the deprecated publishTo", () => {
      const instance = build({ hot: true });
      const publish = mock.method(instance.context.hot, "publish", () => {});
      const client = { marker: "one client" };
      const payload = { action: "error", message: "not allowed" };

      instance.publishTo(client, payload);

      assert.deepStrictEqual(publish.mock.calls[0].arguments, [
        payload,
        client,
      ]);
    });
  });

  describe("with hot disabled", () => {
    it("has no upgrade to answer", () => {
      // Said rather than thrown: a server that owns `upgrade` can pass the
      // request on to whatever else it serves.
      assert.strictEqual(build().handleUpgrade({}, {}, Buffer.alloc(0)), false);
    });

    it("takes an onConnect listener and does nothing with it", () => {
      const instance = build();

      assert.doesNotThrow(() => instance.onConnect(() => {}));
    });

    it("takes a payload for one client and drops that too", () => {
      const instance = build();

      assert.doesNotThrow(() =>
        instance.publish({ action: "error", message: "x" }, {}),
      );
      assert.doesNotThrow(() =>
        instance.publishTo({}, { action: "error", message: "x" }),
      );
    });

    it("takes a payload and drops it, rather than making the caller ask", () => {
      const instance = build();

      assert.doesNotThrow(() => instance.publish({ action: "progress" }));
    });
  });
});
