import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import createSocket from "../client-src/clients/createSocket";
import * as socketModule from "../client-src/socket";

// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

/**
 * A transport that is driven from the test rather than from a network. Every
 * instance is recorded, so a reconnection can be told apart from the first
 * connection.
 * @returns {Record<string, unknown>} the constructor and what it built
 */
function createFakeClient() {
  /** @type {Record<string, unknown>[]} */
  const instances = [];

  class FakeClient {
    /**
     * @param {string} url url
     * @param {Record<string, unknown>=} options client options
     */
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.closed = false;
      instances.push(this);
    }

    onOpen(fn) {
      this.openHandler = fn;
    }

    onClose(fn) {
      this.closeHandler = fn;
    }

    onMessage(fn) {
      this.messageHandler = fn;
    }

    close() {
      this.closed = true;
    }
  }

  return { FakeClient, instances };
}

/**
 * @param {Record<string, unknown>} info mock of `console.info`
 * @returns {boolean} true when it was told about a reconnect
 */
const announcesReconnect = (info) =>
  info.mock.calls.some((call) =>
    call.arguments[0].includes("Trying to reconnect"),
  );

describe("createSocket", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("hands each message to every listener", () => {
    const { FakeClient, instances } = createFakeClient();
    const socket = createSocket(FakeClient, "ws://localhost/hmr");
    /** @type {string[]} */
    const first = [];
    /** @type {string[]} */
    const second = [];

    socket.addMessageListener((event) => first.push(event.data));
    socket.addMessageListener((event) => second.push(event.data));

    instances[0].messageHandler('{"action":"built"}');

    // Several entries on one page share a connection, so one message has to
    // reach all of them.
    assert.deepStrictEqual(first, ['{"action":"built"}']);
    assert.deepStrictEqual(second, ['{"action":"built"}']);
  });

  it("passes the url and the client options to the transport", () => {
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "http://localhost/__webpack_hmr", {
      clientOptions: { timeout: 5000 },
    });

    assert.strictEqual(instances[0].url, "http://localhost/__webpack_hmr");
    assert.deepStrictEqual(instances[0].options, { timeout: 5000 });
  });

  it("reconnects after a drop, backing off between attempts", () => {
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "ws://localhost/hmr", {
      retryDelay: (attempt) => (attempt + 1) * 1000,
    });

    instances[0].closeHandler();
    assert.strictEqual(instances.length, 1);

    // Nothing before the delay is up, then exactly one new connection.
    mock.timers.tick(999);
    assert.strictEqual(instances.length, 1);
    mock.timers.tick(1);
    assert.strictEqual(instances.length, 2);

    // The second attempt waits longer than the first.
    instances[1].closeHandler();
    mock.timers.tick(1999);
    assert.strictEqual(instances.length, 2);
    mock.timers.tick(1);
    assert.strictEqual(instances.length, 3);
  });

  it("starts the backoff over once a connection opens", () => {
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "ws://localhost/hmr", {
      retryDelay: (attempt) => (attempt + 1) * 1000,
    });

    instances[0].closeHandler();
    mock.timers.tick(1000);

    // A reconnection that succeeded means the next drop is a fresh outage,
    // not the continuation of the last one.
    instances[1].openHandler();
    instances[1].closeHandler();

    mock.timers.tick(1000);
    assert.strictEqual(instances.length, 3);
  });

  it("gives up after the configured number of retries", () => {
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "ws://localhost/hmr", {
      retries: 2,
      retryDelay: () => 1000,
    });

    for (let i = 0; i < 5; i++) {
      const last = instances.at(-1);

      if (!last.closed) {
        last.closeHandler();
      }

      mock.timers.tick(1000);
    }

    // The first connection plus two retries, and no more: a server that is
    // not coming back must not fill the console forever.
    assert.strictEqual(instances.length, 3);
  });

  it("keeps retrying when told to", () => {
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "http://localhost/__webpack_hmr", {
      retries: Infinity,
      retryDelay: () => 1000,
    });

    for (let i = 0; i < 20; i++) {
      instances.at(-1).closeHandler();
      mock.timers.tick(1000);
    }

    assert.strictEqual(instances.length, 21);
  });

  it("backs off exponentially by default", () => {
    const { FakeClient, instances } = createFakeClient();

    // No `retryDelay`: the default doubles each time, so a server that is
    // down does not get hammered once a second forever.
    createSocket(FakeClient, "ws://localhost/hmr");

    instances[0].closeHandler();
    mock.timers.tick(1100);
    assert.strictEqual(instances.length, 2);

    instances[1].closeHandler();
    // The second wait is past two seconds, which the first was not.
    mock.timers.tick(1100);
    assert.strictEqual(instances.length, 2);
    mock.timers.tick(1000);
    assert.strictEqual(instances.length, 3);
  });

  it("says it is reconnecting while the attempts are bounded", () => {
    const info = mock.method(globalThis.console, "info", () => {});
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "ws://localhost/hmr", {
      retries: 2,
      retryDelay: () => 1000,
    });

    instances[0].closeHandler();

    assert.ok(announcesReconnect(info));

    info.mock.restore();
  });

  it("stays quiet when it will keep retrying forever", () => {
    const info = mock.method(globalThis.console, "info", () => {});
    const { FakeClient, instances } = createFakeClient();

    createSocket(FakeClient, "http://localhost/__webpack_hmr", {
      retries: Infinity,
      retryDelay: () => 1000,
    });

    for (let i = 0; i < 5; i++) {
      instances.at(-1).closeHandler();
      mock.timers.tick(1000);
    }

    // Saying it every few seconds for as long as the page is open is not
    // information, it is noise — and Server-Sent Events never said it before.
    assert.ok(!announcesReconnect(info));

    info.mock.restore();
  });

  it("takes an explicit choice about announcing retries", () => {
    const info = mock.method(globalThis.console, "info", () => {});
    const { FakeClient, instances } = createFakeClient();

    // Bounded attempts would announce themselves, but the caller said not to.
    createSocket(FakeClient, "ws://localhost/hmr", {
      logRetries: false,
      retries: 2,
      retryDelay: () => 1000,
    });

    instances[0].closeHandler();

    assert.ok(!announcesReconnect(info));

    info.mock.restore();
  });

  it("closes cleanly while waiting to reconnect", () => {
    const { FakeClient, instances } = createFakeClient();
    const socket = createSocket(FakeClient, "ws://localhost/hmr", {
      retryDelay: () => 1000,
    });

    // Closed with no live connection, only a pending timer — there is nothing
    // to close, and the timer must not fire afterwards.
    instances[0].closeHandler();
    socket.close();
    mock.timers.tick(10000);

    assert.strictEqual(instances.length, 1);
  });

  it("stops reconnecting once closed", () => {
    const { FakeClient, instances } = createFakeClient();
    const socket = createSocket(FakeClient, "ws://localhost/hmr", {
      retryDelay: () => 1000,
    });

    socket.close();

    assert.strictEqual(instances[0].closed, true);

    // A close the transport had already queued must not schedule a
    // reconnection after the caller asked for none.
    instances[0].closeHandler();
    mock.timers.tick(10000);

    assert.strictEqual(instances.length, 1);
  });
});

// Tooling that listens alongside the runtime reads the connection it holds:
// `@pmmmwh/react-refresh-webpack-plugin` takes `client.client` — the
// `WebSocket` or `EventSource` underneath — through webpack-dev-server's
// `client/socket`, which re-exports this.
describe("the connection the runtime holds", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("is the transport instance while it is connected", () => {
    const { FakeClient, instances } = createFakeClient();
    const socket = createSocket(FakeClient, "/hmr");

    assert.strictEqual(socketModule.client, instances[0]);

    socket.close();
  });

  it("is nothing once the connection drops, and the new one once it is back", () => {
    const { FakeClient, instances } = createFakeClient();
    const socket = createSocket(FakeClient, "/hmr", {
      retryDelay: () => 100,
    });

    instances[0].openHandler();
    instances[0].closeHandler();

    assert.strictEqual(socketModule.client, null);

    mock.timers.tick(100);

    assert.strictEqual(socketModule.client, instances[1]);

    socket.close();
  });

  it("is nothing once the runtime closes it", () => {
    const { FakeClient } = createFakeClient();
    const socket = createSocket(FakeClient, "/hmr");

    socket.close();

    assert.strictEqual(socketModule.client, null);
  });

  it("is not cleared by another endpoint's connection dropping", () => {
    const first = createFakeClient();
    const second = createFakeClient();
    const one = createSocket(first.FakeClient, "/one", { retries: 0 });
    const two = createSocket(second.FakeClient, "/two");

    first.instances[0].closeHandler();

    assert.strictEqual(socketModule.client, second.instances[0]);

    one.close();
    two.close();
  });
});
