import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import EventSourceClient from "../client-src/clients/EventSourceClient";
import WebSocketClient from "../client-src/clients/WebSocketClient";

/**
 * Stand in for the browser's `EventSource`, driven from the test.
 * @returns {Record<string, unknown>} the constructor and what it built
 */
function fakeEventSource() {
  /** @type {Record<string, unknown>[]} */
  const instances = [];

  // `self`, which is what the client reads — the same object as `window` in a
  // browser, and the only one a worker has.
  globalThis.self = {
    EventSource: function EventSource(url) {
      /** @type {Record<string, unknown>} */
      const source = {
        url,
        closed: false,
        listeners: {},
        addEventListener(type, fn) {
          source.listeners[type] = fn;
        },
        close() {
          source.closed = true;
        },
        emit(type, event) {
          if (source.listeners[type]) {
            source.listeners[type](event);
          }
        },
      };

      instances.push(source);

      return source;
    },
  };

  return instances;
}

/**
 * Stand in for the browser's `WebSocket`, plus the anchor the url resolver uses.
 * @returns {Record<string, unknown>} the sockets built
 */
function fakeWebSocket() {
  /** @type {Record<string, unknown>[]} */
  const instances = [];

  globalThis.document = {
    createElement: () => {
      /** @type {Record<string, unknown>} */
      const anchor = {};

      Object.defineProperty(anchor, "href", {
        get: () => anchor.resolved,
        set: (value) => {
          anchor.resolved = /^[a-z]+:\/\//i.test(value)
            ? value
            : `https://example.test${value}`;
        },
      });

      return anchor;
    },
  };

  globalThis.WebSocket = function WebSocket(url) {
    /** @type {Record<string, unknown>} */
    const socket = this;

    socket.url = url;
    socket.closed = false;
    socket.close = () => {
      socket.closed = true;
    };

    instances.push(socket);
  };

  return instances;
}

/**
 * The two transports answer the same calls, so the cases below are written
 * once and run against each. `emit` is how the test plays the browser.
 */
const transports = [
  {
    name: "EventSourceClient",
    Client: EventSourceClient,
    setup: fakeEventSource,
    teardown: () => {
      delete globalThis.self;
    },
    // `EventSource` has no `close` event — a dropped connection is an `error`,
    // which is exactly the difference this shared contract hides.
    emit: (instance, type, event) =>
      instance.emit(type === "close" ? "error" : type, event),
  },
  {
    name: "WebSocketClient",
    Client: WebSocketClient,
    setup: fakeWebSocket,
    teardown: () => {
      delete globalThis.document;
      delete globalThis.WebSocket;
    },
    emit: (instance, type, event) => {
      const handler = {
        open: "onopen",
        close: "onclose",
        message: "onmessage",
      };

      if (instance[handler[type]]) {
        instance[handler[type]](event);
      }
    },
  },
];

for (const { name, Client, setup, teardown, emit } of transports) {
  describe(`${name} (the transport contract)`, () => {
    /** @type {Record<string, unknown>[]} */
    let instances;

    beforeEach(() => {
      // `EventSourceClient` arms a watchdog in its constructor, and the cases
      // below that never close their client would otherwise leave a real
      // interval ticking after the file is done.
      mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      instances = setup();
    });

    afterEach(() => {
      teardown();
      mock.timers.reset();
    });

    it("reports the connection opening", () => {
      const client = new Client("/__webpack_hmr");
      const opened = mock.fn();

      client.onOpen(opened);
      emit(instances[0], "open", {});

      assert.strictEqual(opened.mock.callCount(), 1);
    });

    it("reports the connection closing", () => {
      const client = new Client("/__webpack_hmr");
      const closed = mock.fn();

      client.onClose(closed);
      emit(instances[0], "close", {});

      assert.strictEqual(closed.mock.callCount(), 1);
    });

    it("hands the message on as a string", () => {
      const client = new Client("/__webpack_hmr");
      const received = mock.fn();

      client.onMessage(received);
      emit(instances[0], "message", { data: '{"action":"built"}' });

      assert.deepStrictEqual(received.mock.calls[0].arguments, [
        '{"action":"built"}',
      ]);
    });

    it("tolerates an event arriving before anything is listening", () => {
      const client = new Client("/__webpack_hmr");

      // The caller registers its handlers after constructing, so an event in
      // between must not throw.
      assert.notStrictEqual(client, undefined);
      assert.doesNotThrow(() => {
        emit(instances[0], "open", {});
        emit(instances[0], "message", { data: "{}" });
        emit(instances[0], "close", {});
      });
    });

    it("closes the underlying connection", () => {
      const client = new Client("/__webpack_hmr");

      client.close();

      assert.strictEqual(instances[0].closed, true);
    });

    it("says nothing after being closed", () => {
      const client = new Client("/__webpack_hmr");
      const closed = mock.fn();
      const received = mock.fn();

      client.onClose(closed);
      client.onMessage(received);
      client.close();

      // Whatever the browser had already queued must not reach the caller
      // after it asked for none — or the shared socket reconnects a
      // connection nobody wants.
      emit(instances[0], "close", {});
      emit(instances[0], "message", { data: "{}" });

      assert.strictEqual(closed.mock.callCount(), 0);
      assert.strictEqual(received.mock.callCount(), 0);
    });
  });
}

describe("EventSourceClient (what only it does)", () => {
  /**
   * @param {Record<string, unknown>} instance fake source
   * @param {string} type event type
   * @param {Record<string, unknown>} event event
   */
  function emit(instance, type, event) {
    instance.emit(type, event);
  }

  /** @type {Record<string, unknown>[]} */
  let instances;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    instances = fakeEventSource();
  });

  afterEach(() => {
    delete globalThis.self;
    mock.timers.reset();
  });

  it("reports a close when the connection falls silent", () => {
    const client = new EventSourceClient("/__webpack_hmr", { timeout: 1000 });
    const closed = mock.fn();

    client.onClose(closed);

    // A connection can die without the browser firing `error` at all, so
    // silence past the timeout is the only thing that notices. The watchdog
    // ticks twice per timeout, so the first tick past it is at 1500ms.
    mock.timers.tick(1500);

    assert.strictEqual(closed.mock.callCount(), 1);
    assert.strictEqual(instances[0].closed, true);
  });

  it("keeps the connection while messages keep arriving", () => {
    const client = new EventSourceClient("/__webpack_hmr", { timeout: 1000 });
    const closed = mock.fn();

    client.onClose(closed);

    for (let i = 0; i < 4; i++) {
      mock.timers.tick(600);
      emit(instances[0], "message", { data: "💓" });
    }

    assert.strictEqual(closed.mock.callCount(), 0);
  });

  it("reports a close once, however it was noticed", () => {
    const client = new EventSourceClient("/__webpack_hmr", { timeout: 1000 });
    const closed = mock.fn();

    client.onClose(closed);
    instances[0].emit("error", {});
    // The watchdog is still armed when the error arrives; both must not
    // report, or the shared socket schedules two reconnections.
    mock.timers.tick(5000);
    instances[0].emit("error", {});

    assert.strictEqual(closed.mock.callCount(), 1);
  });

  it("stops the watchdog when closed", () => {
    const client = new EventSourceClient("/__webpack_hmr", { timeout: 1000 });
    const closed = mock.fn();

    client.onClose(closed);
    client.close();
    mock.timers.tick(60000);

    assert.strictEqual(closed.mock.callCount(), 0);
  });

  it("ignores an open that arrives after it was closed", () => {
    const client = new EventSourceClient("/__webpack_hmr", { timeout: 1000 });
    const opened = mock.fn();

    client.onOpen(opened);
    client.close();

    // A connection that completed its handshake as the caller closed it would
    // otherwise look open, and reset the watchdog on a dead source.
    instances[0].emit("open", {});

    assert.strictEqual(opened.mock.callCount(), 0);
  });

  it("falls back to a default timeout", () => {
    const client = new EventSourceClient("/__webpack_hmr");

    assert.strictEqual(client.timeout, 20000);
  });
});
