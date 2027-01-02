import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { problemLine } from "../client-src/problem";
import {
  createEventStream,
  createHot,
  formatErrors,
  toBundles,
} from "../src/hot";
// `pathMatch` lives with the other request helpers now; the endpoint it routes
// to is still what these cases are about, so they stay here.
import { CORS_LOCAL_ORIGINS, pathMatch } from "../src/utils";

// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

/** @type {Record<string, unknown>} */
const noopLogger = { log() {}, warn() {} };

/**
 * Build a minimal compiler-like object so we can drive `invalid`/`done` from
 * the test without spinning up webpack.
 * @param {Record<string, unknown>=} logger logger returned by getInfrastructureLogger
 * @returns {{ hooks: Record<string, unknown>, emitInvalid: () => void, emitDone: (stats: import("webpack").Stats) => void }} fake compiler
 */
function makeFakeCompiler(logger = noopLogger) {
  const invalidTaps = [];
  const doneTaps = [];
  return {
    hooks: {
      invalid: { tap: (name, fn) => invalidTaps.push(fn) },
      done: { tap: (name, fn) => doneTaps.push(fn) },
    },
    getInfrastructureLogger: () => logger,
    emitInvalid(fileName) {
      for (const fn of invalidTaps) fn(fileName);
    },
    emitDone(stats) {
      for (const fn of doneTaps) fn(stats);
    },
  };
}

/**
 * Build a minimal Stats-like object that satisfies `toBundles`.
 * @param {Record<string, unknown>=} overrides field overrides applied on top of the defaults
 * @returns {Record<string, unknown>} fake stats
 */
function makeFakeStats(overrides = {}) {
  return {
    toJson() {
      return {
        time: 5,
        hash: "abc",
        warnings: [],
        errors: [],
        modules: [],
        ...overrides,
      };
    },
    compilation: undefined,
  };
}

/**
 * Attach a fake response to the given event stream and collect every chunk
 * written to it.
 * @param {Record<string, unknown>} eventStream stream returned by createEventStream or hot instance
 * @param {{ httpVersion?: string }=} reqOverrides overrides for the fake req
 * @returns {{ res: Record<string, unknown>, writes: string[], headers: Record<string, unknown> }} captured state
 */
function attachClient(eventStream, reqOverrides = {}) {
  const writes = [];
  /** @type {Record<string, unknown> | undefined} */
  let headers;
  const res = {
    writableEnded: false,
    write: (chunk) => {
      writes.push(chunk);
    },
    writeHead: (_code, h) => {
      headers = h;
    },
    end: () => {
      res.writableEnded = true;
    },
  };
  const req = {
    httpVersion: "1.1",
    socket: { setKeepAlive: () => {} },
    on: () => {},
    // A real request always carries these, even when empty, and the handshake
    // reads `Origin` off them.
    headers: {},
    ...reqOverrides,
  };
  eventStream.handler(req, res);
  return { res, writes, headers };
}

describe("hot middleware (unit)", () => {
  describe("pathMatch", () => {
    it("takes the long way for a url whose parsing could spell the path", () => {
      // Percent-encoding, and the tabs and newlines a url parser strips.
      assert.strictEqual(
        pathMatch("/__webpack_hm%72", "/__webpack_hmr"),
        false,
      );
      assert.strictEqual(pathMatch("/__web\tpack_hmr", "/__webpack_hmr"), true);
      assert.strictEqual(
        pathMatch("/__web\npack_hmr?x=1", "/__webpack_hmr"),
        true,
      );
    });

    it("turns down a url without the path's last segment at once", () => {
      assert.strictEqual(pathMatch("/main.js", "/__webpack_hmr"), false);
      assert.strictEqual(
        pathMatch("/assets/main.js?v=1", "/hmr/events"),
        false,
      );
    });

    it("matches a path written with percent-encoding that parsing adds", () => {
      assert.strictEqual(pathMatch('/hmr"events', "/hmr%22events"), true);
      assert.strictEqual(pathMatch("/hmr%22events", "/hmr%22events"), true);
      assert.strictEqual(pathMatch("/main.js", "/hmr%22events"), false);
    });

    it("parses a url that holds the segment elsewhere", () => {
      assert.strictEqual(
        pathMatch("/x?__webpack_hmr", "/__webpack_hmr"),
        false,
      );
      assert.strictEqual(
        pathMatch("/a/../__webpack_hmr", "/__webpack_hmr"),
        true,
      );
    });

    it("matches exact pathname", () => {
      assert.strictEqual(pathMatch("/__webpack_hmr", "/__webpack_hmr"), true);
    });

    it("strips query string", () => {
      assert.strictEqual(
        pathMatch("/__webpack_hmr?name=app", "/__webpack_hmr"),
        true,
      );
    });

    it("returns false on mismatch", () => {
      assert.strictEqual(pathMatch("/bundle.js", "/__webpack_hmr"), false);
    });

    it("returns false when the path has a trailing segment", () => {
      assert.strictEqual(
        pathMatch("/__webpack_hmr/extra", "/__webpack_hmr"),
        false,
      );
    });

    it("strips a fragment", () => {
      assert.strictEqual(
        pathMatch("/__webpack_hmr#section", "/__webpack_hmr"),
        true,
      );
    });

    it("matches absolute urls by pathname", () => {
      assert.strictEqual(
        pathMatch(
          "http://localhost:3000/__webpack_hmr?name=app",
          "/__webpack_hmr",
        ),
        true,
      );
    });

    it("does not mistake a protocol-relative host for a pathname", () => {
      assert.strictEqual(pathMatch("//__webpack_hmr", "/__webpack_hmr"), false);
    });

    it("returns false when url is undefined", () => {
      assert.strictEqual(pathMatch(undefined, "/__webpack_hmr"), false);
    });

    it("returns false on malformed urls without throwing", () => {
      assert.strictEqual(pathMatch("http://[bad", "/__webpack_hmr"), false);
    });
  });

  describe("formatErrors", () => {
    it("returns an empty array when input is empty", () => {
      assert.deepStrictEqual(formatErrors([]), []);
    });

    it("passes through string errors unchanged", () => {
      assert.deepStrictEqual(formatErrors(["boom"]), ["boom"]);
    });

    it("formats webpack 5 error objects", () => {
      assert.deepStrictEqual(
        formatErrors([{ moduleName: "./foo.js", loc: "1:1", message: "boom" }]),
        ["./foo.js 1:1\nboom"],
      );
    });

    it("says only the message when webpack named no module", () => {
      // Not `" \nboom"`: the overlay reads the first line as the heading, so
      // a line holding a single space is a heading with nothing in it.
      assert.deepStrictEqual(formatErrors([{ message: "boom" }]), ["boom"]);
      assert.deepStrictEqual(formatErrors([{ loc: "main", message: "boom" }]), [
        "boom",
      ]);
    });

    it("puts the module first and the loaders that built it after", () => {
      assert.deepStrictEqual(
        formatErrors([
          { moduleName: "babel-loader!./foo.js", loc: "1:1", message: "boom" },
        ]),
        ["./foo.js (babel-loader!./foo.js) 1:1\nboom"],
      );
    });

    it("names the file as well, when webpack named a different one", () => {
      assert.deepStrictEqual(
        formatErrors([
          { moduleName: "./foo.js", file: "./bar.js", message: "boom" },
        ]),
        ["./foo.js (./bar.js)\nboom"],
      );
    });

    it("does not name the same file twice", () => {
      assert.deepStrictEqual(
        formatErrors([
          { moduleName: "./foo.js", file: "./foo.js", message: "boom" },
        ]),
        ["./foo.js\nboom"],
      );
      assert.deepStrictEqual(
        formatErrors([{ file: "./foo.js", message: "boom" }]),
        ["./foo.js\nboom"],
      );
    });

    // The browser runtime builds the same shape from an error object a server
    // sends over instead of formatting, so the same build has to read the
    // same way either way round.
    it("agrees with what the browser builds from the same error", () => {
      const errors = [
        { moduleName: "./foo.js", loc: "1:1", message: "boom" },
        { moduleName: "babel-loader!./foo.js", message: "boom" },
        { moduleName: "./foo.js", file: "./bar.js", message: "boom" },
        { file: "./foo.js", message: "boom" },
        { loc: "main", message: "boom" },
      ];

      assert.deepStrictEqual(formatErrors(errors), errors.map(problemLine));
    });
  });

  describe("toBundles", () => {
    it("reports one bundle for a single compilation", () => {
      const bundles = toBundles(makeFakeStats({ name: "app" }), undefined);

      assert.strictEqual(bundles.length, 1);
      assert.strictEqual(bundles[0].name, "app");
      assert.strictEqual(bundles[0].hash, "abc");
    });

    it("reports the compilation itself when it has neither modules nor children", () => {
      const bundles = toBundles(
        makeFakeStats({ modules: undefined, name: "app" }),
        undefined,
      );

      assert.strictEqual(bundles.length, 1);
      assert.strictEqual(bundles[0].name, "app");
      assert.strictEqual(bundles[0].hash, "abc");
    });

    it("publishes the compilation's own hash, not a child compilation's", () => {
      const stats = makeFakeStats({
        hash: "parent",
        children: [{ name: "child-one", hash: "child" }],
      });

      // `children` is forced off, but a plugin's child compilation must not
      // reach the payload even when webpack reports one: the client compares
      // the hash it is given against its own bundle's.
      const bundles = toBundles(stats, { children: true });

      assert.strictEqual(bundles.length, 1);
      assert.strictEqual(bundles[0].hash, "parent");
    });

    it("takes the payload's diagnostics from the stats option", () => {
      /** @type {Record<string, unknown>} */
      let requested;
      /** @type {Record<string, unknown>} */
      let resolvedFrom;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: {
          createStatsOptions: (option) => {
            resolvedFrom = option;
            return { errors: true, warnings: false };
          },
        },
      };

      toBundles(stats, undefined, "errors-only");

      // Presets are webpack's to interpret, so the option goes to it as given.
      assert.strictEqual(resolvedFrom, "errors-only");
      assert.strictEqual(requested.errors, true);
      assert.strictEqual(requested.warnings, false);
    });

    it("reports both when no stats option is set", () => {
      /** @type {Record<string, unknown>} */
      let requested;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: { createStatsOptions: () => ({}) },
      };

      toBundles(stats, undefined, undefined);

      assert.strictEqual(requested.errors, true);
      assert.strictEqual(requested.warnings, true);
    });

    it("lets the deprecated statsOptions win over the stats option", () => {
      /** @type {Record<string, unknown>} */
      let requested;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: {
          createStatsOptions: () => ({ errors: true, warnings: false }),
        },
      };

      toBundles(stats, { warnings: true }, "errors-only");

      assert.strictEqual(requested.warnings, true);
    });

    it("keeps the fields the client needs, whatever statsOptions asks for", () => {
      /** @type {Record<string, unknown>} */
      let requested;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: undefined,
      };

      toBundles(stats, {
        hash: false,
        timings: false,
        children: true,
      });

      assert.strictEqual(requested.hash, true);
      assert.strictEqual(requested.timings, true);
      assert.strictEqual(requested.children, false);
    });
  });

  describe("createEventStream", () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    });

    afterEach(() => {
      mock.timers.reset();
    });

    it("emits a heartbeat at the configured interval", () => {
      const stream = createEventStream(1000, noopLogger);
      const writes = [];
      const fakeRes = {
        writableEnded: false,
        write: (chunk) => writes.push(chunk),
        writeHead: () => {},
        end: () => {},
      };
      const fakeReq = {
        httpVersion: "1.1",
        headers: {},
        socket: { setKeepAlive: () => {} },
        on: () => {},
      };

      stream.handler(fakeReq, fakeRes);
      writes.length = 0;
      mock.timers.tick(1000);

      assert.strictEqual(
        writes.some((w) => w.includes("💓")),
        true,
      );

      stream.close();
    });

    it("publishes JSON payloads to attached clients", () => {
      const stream = createEventStream(5000, noopLogger);
      const writes = [];
      const fakeRes = {
        writableEnded: false,
        write: (chunk) => writes.push(chunk),
        writeHead: () => {},
        end: () => {},
      };
      const fakeReq = {
        httpVersion: "1.1",
        headers: {},
        socket: { setKeepAlive: () => {} },
        on: () => {},
      };

      stream.handler(fakeReq, fakeRes);
      stream.publish({ action: "built", hash: "abc" });

      assert.strictEqual(
        writes.some((w) => w.includes('"action":"built"')),
        true,
      );
      assert.strictEqual(
        writes.some((w) => w.includes('"hash":"abc"')),
        true,
      );

      stream.close();
    });

    it("close ends connected clients", () => {
      const stream = createEventStream(5000, noopLogger);
      let ended = false;
      const fakeRes = {
        writableEnded: false,
        write: () => {},
        writeHead: () => {},
        end: () => {
          ended = true;
        },
      };
      const fakeReq = {
        httpVersion: "1.1",
        headers: {},
        socket: { setKeepAlive: () => {} },
        on: () => {},
      };

      stream.handler(fakeReq, fakeRes);
      stream.close();

      assert.strictEqual(ended, true);
    });

    it("does not catch a client up on a response that already ended", () => {
      const stream = createEventStream(5000, noopLogger);
      const { res, writes } = attachClient(stream);

      res.end();
      writes.length = 0;

      stream.publishTo(res, { action: "sync", hash: "abc" });

      assert.strictEqual(writes.length, 0);

      stream.close();
    });

    it("skips clients whose response already ended", () => {
      const stream = createEventStream(5000, noopLogger);
      const { res, writes } = attachClient(stream);

      // The response was ended by something else (a shutting down server, a
      // proxy) and `close` has not been dispatched yet — writing to it throws.
      res.end();
      writes.length = 0;

      stream.publish({ action: "built", hash: "abc" });

      assert.strictEqual(writes.length, 0);

      stream.close();
    });

    it("reports a client disconnecting once, however often close fires", () => {
      const messages = [];
      const stream = createEventStream(5000, {
        log: (message) => messages.push(message),
      });
      /** @type {() => void} */
      let closeHandler = () => {};

      attachClient(stream, {
        on: (event, fn) => {
          if (event === "close") closeHandler = fn;
        },
      });

      closeHandler();
      closeHandler();

      assert.deepStrictEqual(
        messages.filter((message) => message.startsWith("Client disconnected")),
        ["Client disconnected (0 active)"],
      );

      stream.close();
    });

    it("drops a client whose request was already destroyed", () => {
      const messages = [];
      const stream = createEventStream(5000, {
        log: (message) => messages.push(message),
      });

      attachClient(stream, { destroyed: true });

      // `close` never fires for a request that is already gone, so the client
      // has to be dropped by the handshake itself.
      assert.ok(messages.includes("Client disconnected (0 active)"));

      stream.close();
    });

    it("sets Connection: keep-alive for HTTP/1 clients", () => {
      const stream = createEventStream(5000, noopLogger);
      const { headers } = attachClient(stream, { httpVersion: "1.1" });
      assert.strictEqual(headers.Connection, "keep-alive");
      stream.close();
    });

    it("does not set Connection: keep-alive for HTTP/2 clients", () => {
      const stream = createEventStream(5000, noopLogger);
      const { headers } = attachClient(stream, { httpVersion: "2.0" });
      assert.strictEqual(headers.Connection, undefined);
      stream.close();
    });

    // The endpoint used to answer every request with
    // `Access-Control-Allow-Origin: *`, inherited from `webpack-hot-middleware`.
    // A payload carries a build's module paths and the source frames webpack
    // puts in a parse error, so that grant let any site the developer had open
    // read their source. The grant is now scoped, and nothing is rejected here
    // either way — a refusal is the host's, through `onConnect`.
    describe("the cross-origin grant", () => {
      /**
       * The grant one client is given, and nothing else about the handshake.
       * @param {Record<string, unknown>} cors the `cors` option, `undefined` for the default
       * @param {string=} origin the origin the request carries, if any
       * @returns {{ allow: string | undefined, vary: string | undefined }} the headers that decide it
       */
      const grantFor = (cors, origin) => {
        const stream =
          cors === undefined
            ? createEventStream(5000, noopLogger)
            : createEventStream(5000, noopLogger, cors);
        const { headers } = attachClient(
          stream,
          origin === undefined ? {} : { headers: { origin } },
        );

        stream.close();

        return {
          allow: headers["Access-Control-Allow-Origin"],
          vary: headers.Vary,
        };
      };

      // Until 8.4 this endpoint answered every request with
      // `Access-Control-Allow-Origin: *`, with no option to turn it off, so
      // that is what the default still is: narrowing it would stop a page
      // served from anywhere else reading its own build, and that is a break.
      // The WebSocket transport is new and starts narrow — see its own tests.
      // TODO in the next major release this becomes the local origins too.
      describe("by default", () => {
        for (const origin of [
          "http://localhost:3000",
          "https://evil.example",
          "http://192.168.1.10:3000",
          "null",
        ]) {
          it(`grants ${origin}, as it did before the option existed`, () => {
            assert.deepStrictEqual(grantFor(undefined, origin), {
              allow: "*",
              vary: undefined,
            });
          });
        }

        it("still serves a client that sent no origin at all", () => {
          // Which is every same-origin `EventSource`: a browser sends no
          // `Origin` for one, so the default must not be read as a refusal.
          const stream = createEventStream(5000, noopLogger);
          const { headers, writes } = attachClient(stream);

          assert.strictEqual(
            headers["Content-Type"],
            "text/event-stream;charset=utf-8",
          );
          assert.ok(writes.includes("\n"));

          stream.close();
        });
      });

      // What the default becomes in the next major, and what the WebSocket
      // transport already does. Vite's `server.cors` default, for Vite's
      // reason: a page on another port of the same machine is the one
      // cross-origin case that is normal in development.
      describe("the local origins", () => {
        for (const origin of [
          "http://localhost:3000",
          "http://localhost",
          "https://localhost:8080",
          "http://app.localhost:3000",
          "http://127.0.0.1:3000",
          "http://[::1]:3000",
        ]) {
          it(`grant the local origin ${origin}`, () => {
            assert.deepStrictEqual(grantFor(CORS_LOCAL_ORIGINS, origin), {
              allow: origin,
              vary: "Origin",
            });
          });
        }

        for (const origin of [
          "https://evil.example",
          // The pattern is anchored at both ends, so neither half of a
          // hostname that merely contains a local one counts as one.
          "http://localhost.evil.example",
          "http://127.0.0.1.evil.example",
          "http://192.168.1.10:3000",
          // What a sandboxed frame or a `file:` page sends.
          "null",
        ]) {
          it(`grant nothing to ${origin}`, () => {
            assert.deepStrictEqual(grantFor(CORS_LOCAL_ORIGINS, origin), {
              allow: undefined,
              vary: "Origin",
            });
          });
        }
      });

      it("grants every origin for true", () => {
        assert.deepStrictEqual(grantFor(true, "https://evil.example"), {
          allow: "*",
          vary: undefined,
        });
      });

      it("grants nothing at all for false", () => {
        assert.deepStrictEqual(grantFor(false, "http://localhost:3000"), {
          allow: undefined,
          vary: undefined,
        });
      });

      it("takes one origin as a string", () => {
        assert.deepStrictEqual(
          grantFor("http://localhost:3000", "http://localhost:3000"),
          { allow: "http://localhost:3000", vary: "Origin" },
        );
        assert.strictEqual(
          grantFor("http://localhost:3000", "https://evil.example").allow,
          undefined,
        );
      });

      it("takes a list, of strings and patterns together", () => {
        const cors = ["http://localhost:3000", /^https:\/\/\w+\.test$/];

        assert.strictEqual(
          grantFor(cors, "http://localhost:3000").allow,
          "http://localhost:3000",
        );
        assert.strictEqual(
          grantFor(cors, "https://app.test").allow,
          "https://app.test",
        );
        assert.strictEqual(
          grantFor(cors, "https://evil.example").allow,
          undefined,
        );
      });

      it("takes a pattern", () => {
        assert.strictEqual(
          grantFor(/^http:\/\/app\./, "http://app.test").allow,
          "http://app.test",
        );
        assert.strictEqual(
          grantFor(/^http:\/\/app\./, "http://evil.test").allow,
          undefined,
        );
      });

      // `test()` on a `g` or `y` pattern leaves `lastIndex` at the end of the
      // match, and the option is resolved once and then reused for every
      // request — so the same origin was granted and refused by turns. One
      // instance, asked twice, is the whole test: a pattern written fresh each
      // time would never show it.
      for (const [name, cors] of [
        ["global", /^http:\/\/a$/g],
        ["sticky", /^http:\/\/a$/y],
      ]) {
        it(`matches a ${name} pattern on every request, not every other one`, () => {
          assert.strictEqual(grantFor(cors, "http://a").allow, "http://a");
          assert.strictEqual(grantFor(cors, "http://a").allow, "http://a");
          assert.strictEqual(grantFor(cors, "http://a").allow, "http://a");
        });
      }

      it("matches a global pattern inside a list on every request", () => {
        const cors = ["http://b", /^http:\/\/a$/g];

        assert.strictEqual(grantFor(cors, "http://a").allow, "http://a");
        assert.strictEqual(grantFor(cors, "http://a").allow, "http://a");
      });

      it("asks a function about each origin", () => {
        const cors = (origin) => origin.endsWith(".internal");

        assert.strictEqual(
          grantFor(cors, "http://build.internal").allow,
          "http://build.internal",
        );
        assert.strictEqual(
          grantFor(cors, "https://evil.example").allow,
          undefined,
        );
      });

      // So a `cors` written for Vite or `expressjs/cors` reads the same here.
      describe("as an { origin } object", () => {
        it("takes the same values", () => {
          assert.strictEqual(
            grantFor({ origin: ["http://a"] }, "http://a").allow,
            "http://a",
          );
          assert.strictEqual(
            grantFor({ origin: /^http:\/\/a/ }, "http://a").allow,
            "http://a",
          );
        });

        it("reflects every origin for true", () => {
          // Which is how `expressjs/cors` reads it: everyone, but named rather
          // than wildcarded.
          assert.deepStrictEqual(
            grantFor({ origin: true }, "https://evil.example"),
            { allow: "https://evil.example", vary: "Origin" },
          );
        });

        it("grants nothing for false, or for no origin key at all", () => {
          assert.strictEqual(
            grantFor({ origin: false }, "http://localhost:3000").allow,
            undefined,
          );
          assert.strictEqual(
            grantFor({}, "http://localhost:3000").allow,
            undefined,
          );
        });
      });

      it("grants nothing when there is no origin to echo", () => {
        assert.strictEqual(
          grantFor(["http://localhost:3000"]).allow,
          undefined,
        );
      });

      it("does not read two origins as one", () => {
        // Node joins repeated headers with a comma, so a request carrying
        // `Origin` twice arrives as one string. Matching it has to fail rather
        // than match either half.
        assert.strictEqual(
          grantFor(
            ["http://localhost:3000"],
            "http://localhost:3000, https://evil.example",
          ).allow,
          undefined,
        );
        // And a pattern has to refuse it too, which is what anchoring the
        // local-origins one at both ends is for.
        assert.strictEqual(
          grantFor(
            CORS_LOCAL_ORIGINS,
            "http://localhost:3000, https://evil.example",
          ).allow,
          undefined,
        );
      });
    });

    it("broadcasts events to every attached client", () => {
      const stream = createEventStream(5000, noopLogger);
      const clients = [
        attachClient(stream),
        attachClient(stream),
        attachClient(stream),
      ];

      for (const c of clients) c.writes.length = 0;

      stream.publish({ action: "built", hash: "xyz" });

      for (const c of clients) {
        assert.strictEqual(
          c.writes.some((w) => w.includes('"hash":"xyz"')),
          true,
        );
      }

      stream.close();
    });

    it("logs client connect and disconnect with the active count", () => {
      const messages = [];
      const stream = createEventStream(5000, {
        log: (message) => messages.push(message),
      });
      /** @type {() => void} */
      let closeHandler = () => {};
      const fakeReq = {
        httpVersion: "1.1",
        headers: {},
        socket: { setKeepAlive: () => {} },
        on: (event, fn) => {
          if (event === "close") closeHandler = fn;
        },
      };
      const fakeRes = {
        writableEnded: false,
        write: () => {},
        writeHead: () => {},
        end: () => {},
      };

      stream.handler(fakeReq, fakeRes);
      assert.ok(messages.includes("Client connected (1 active)"));

      closeHandler();
      assert.ok(messages.includes("Client disconnected (0 active)"));

      stream.close();
    });
  });
});

describe("createHot", () => {
  it("logs that HMR is enabled with the served path", () => {
    const messages = [];
    const compiler = makeFakeCompiler({
      log: (message) => messages.push(message),
    });

    const hot = createHot(compiler, { path: "/__hmr" });

    // Which transport answered is part of it: the two are configured the same
    // way but fail in different places.
    assert.ok(
      messages.includes(
        'Hot module replacement enabled, serving events at "/__hmr" over Server-Sent Events',
      ),
    );

    hot.close();
  });

  it("exposes publish() so callers can broadcast custom payloads", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    hot.publish({ action: "custom-thing", payload: 42 });

    assert.strictEqual(
      writes.some(
        (w) =>
          w.includes('"action":"custom-thing"') && w.includes('"payload":42'),
      ),
      true,
    );

    hot.close();
  });

  it("includes the changed file in the building payload", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitInvalid("/src/index.js");

    assert.strictEqual(
      writes.some(
        (w) =>
          w.includes('"action":"building"') &&
          w.includes('"file":"/src/index.js"'),
      ),
      true,
    );

    hot.close();
  });

  it("omits the file field when the invalid hook reports none", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitInvalid();

    const building = writes.find((w) => w.includes('"action":"building"'));
    assert.notStrictEqual(building, undefined);
    assert.ok(!building.includes('"file"'));

    hot.close();
  });

  it("ends a response whose headers were already sent instead of registering it", async () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    const server = http.createServer((req, res) => {
      // Another middleware already started this response before the SSE
      // handshake sees it.
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("already-started");

      hot.handle(req, res);
      // Were the response wrongly registered as a client, this frame would
      // show up in the body below.
      hot.publish({ action: "custom" });
    });

    await new Promise((resolve) => {
      server.listen(0, resolve);
    });
    const { port } = server.address();

    const response = await fetch(`http://127.0.0.1:${port}/__webpack_hmr`);
    const body = await response.text();

    assert.strictEqual(response.headers.get("content-type"), "text/plain");
    assert.strictEqual(body, "already-started");

    hot.close();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it("includes the compilation name in the building payload", () => {
    const compiler = makeFakeCompiler();
    compiler.name = "main";
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitInvalid();

    // The client pairs `building` with the `built`/`sync` that follows by
    // name — without it the building indicator can never be hidden.
    const building = writes.find((w) => w.includes('"action":"building"'));
    assert.ok(building.includes('"name":"main"'));

    hot.close();
  });

  it("names the building payload after the compiler that invalidated in a multi-compiler", () => {
    const app = makeFakeCompiler();
    app.name = "app";
    const widget = makeFakeCompiler();
    widget.name = "widget";
    const multi = makeFakeCompiler();
    multi.compilers = [app, widget];
    const hot = createHot(multi, {});
    const { writes } = attachClient({ handler: hot.handle });

    widget.emitInvalid("/src/widget.js");

    const building = writes.filter((w) => w.includes('"action":"building"'));
    assert.strictEqual(building.length, 1);
    assert.ok(building[0].includes('"name":"widget"'));
    assert.ok(building[0].includes('"file":"/src/widget.js"'));

    hot.close();
  });

  it("publishes sync instead of built when a bundle's hash did not change", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(makeFakeStats({ hash: "same" }));
    writes.length = 0;

    // A rebuild that produced the same hash (e.g. another bundle of a
    // multi-compiler changed) must not be announced as `built`.
    compiler.emitInvalid();
    compiler.emitDone(makeFakeStats({ hash: "same" }));

    assert.strictEqual(
      writes.some((w) => w.includes('"action":"sync"')),
      true,
    );
    assert.strictEqual(
      writes.some((w) => w.includes('"action":"built"')),
      false,
    );

    hot.close();
  });

  it("pairs bundles sharing a name by occurrence so unchanged ones publish sync", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    // Webpack does not forbid two configs with the same name. Pairing by name
    // alone would compare the second "app" against the first one's hash and
    // report it as built on every rebuild.
    const multiStats = {
      stats: [
        makeFakeStats({ name: "app", hash: "a1" }),
        makeFakeStats({ name: "app", hash: "b1" }),
      ],
    };

    compiler.emitDone(multiStats);
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(multiStats);

    assert.strictEqual(
      writes.filter((w) => w.includes('"action":"sync"')).length,
      2,
    );
    assert.strictEqual(
      writes.some((w) => w.includes('"action":"built"')),
      false,
    );

    hot.close();
  });

  const CONTEXT = path.resolve("/app");

  /**
   * @param {string[]} copied the files the build copied, from `public/`
   * @param {string[]=} modified the files that started it
   * @returns {Record<string, unknown>} fake stats of that build
   */
  function copyingBuild(copied, modified) {
    return {
      ...makeFakeStats({ hash: "same" }),
      compilation: {
        compiler: {
          context: CONTEXT,
          modifiedFiles:
            modified &&
            new Set(modified.map((file) => path.resolve(CONTEXT, file))),
        },
        getAssets: () => [
          { name: "main.js", info: {} },
          ...copied.map((name) => ({
            name,
            info: { copied: true, sourceFilename: `public/${name}` },
          })),
        ],
      },
    };
  }

  /**
   * @param {Record<string, unknown>[]} builds the builds, one after another
   * @returns {string[]} what the second and later ones published
   */
  function publishedAfterFirst(builds) {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(builds[0]);
    writes.length = 0;

    for (const build of builds.slice(1)) {
      compiler.emitInvalid();
      compiler.emitDone(build);
    }

    hot.close();

    return writes;
  }

  it("names a copied file whose source changed, though the hash did not", () => {
    const writes = publishedAfterFirst([
      copyingBuild(["index.html", "data.json"]),
      copyingBuild(["index.html", "data.json"], ["public/index.html"]),
    ]);

    assert.strictEqual(
      writes.some(
        (w) =>
          w.includes('"action":"built"') &&
          w.includes('"changedFiles":["index.html"]'),
      ),
      true,
    );
  });

  it("names a copied file that is new", () => {
    const writes = publishedAfterFirst([
      copyingBuild(["index.html"]),
      copyingBuild(["index.html", "about.html"], ["public"]),
    ]);

    assert.strictEqual(
      writes.some((w) => w.includes('"changedFiles":["about.html"]')),
      true,
    );
  });

  it("names nothing when only a module changed, whatever the build wrote", () => {
    // A plugin may write a copied file anew on every build.
    const writes = publishedAfterFirst([
      copyingBuild(["index.html"]),
      copyingBuild(["index.html"], ["src/index.js"]),
    ]);

    assert.strictEqual(
      writes.some((w) => w.includes('"changedFiles"')),
      false,
    );
  });

  it("names nothing for a first build, nor one `invalidate()` started", () => {
    const writes = publishedAfterFirst([
      copyingBuild(["index.html"], ["public/index.html"]),
      copyingBuild(["index.html", "extra.txt"], []),
    ]);

    assert.strictEqual(
      writes.some((w) => w.includes('"changedFiles"')),
      false,
    );
    assert.strictEqual(
      writes.some((w) => w.includes('"action":"sync"')),
      true,
    );
  });

  it("keeps what a failed build changed for the build that fixes it", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    // Errors left out of the payload by the `stats` option: webpack is asked.
    const failing = {
      ...copyingBuild(["index.html"], ["public/index.html"]),
      hasErrors: () => true,
    };

    compiler.emitDone(copyingBuild(["index.html"]));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(failing);

    const fromFailed = writes.splice(0);

    compiler.emitInvalid();
    compiler.emitDone(copyingBuild(["index.html"], ["src/index.js"]));

    const fromFix = writes.splice(0);

    hot.close();

    assert.strictEqual(
      fromFailed.some((w) => w.includes('"changedFiles"')),
      false,
    );
    assert.strictEqual(
      fromFix.filter((w) => w.includes('"changedFiles":["index.html"]')).length,
      1,
    );
  });

  it("does not name again what a child that did not rebuild copied", () => {
    const app = {
      ...copyingBuild(["index.html"], ["public/index.html"]),
      name: "app",
    };
    const writes = publishedAfterFirst([
      { stats: [{ ...copyingBuild(["index.html"]), name: "app" }] },
      { stats: [app] },
      // Webpack hands back the same stats for a child that did not rebuild.
      { stats: [app] },
    ]);

    assert.strictEqual(
      writes.filter((w) => w.includes('"changedFiles"')).length,
      1,
    );
  });

  it("publishes built when the bundle's hash changed", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(makeFakeStats({ hash: "one" }));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(makeFakeStats({ hash: "two" }));

    assert.strictEqual(
      writes.some(
        (w) => w.includes('"action":"built"') && w.includes('"hash":"two"'),
      ),
      true,
    );

    hot.close();
  });

  it("publishes built only for the changed bundles of a multi-compiler", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone({
      stats: [
        makeFakeStats({ name: "app", hash: "app-1" }),
        makeFakeStats({ name: "admin", hash: "admin-1" }),
      ],
    });
    writes.length = 0;

    // Only "admin" rebuilt.
    compiler.emitInvalid();
    compiler.emitDone({
      stats: [
        makeFakeStats({ name: "app", hash: "app-1" }),
        makeFakeStats({ name: "admin", hash: "admin-2" }),
      ],
    });

    assert.strictEqual(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"action":"sync"'),
      ),
      true,
    );
    assert.strictEqual(
      writes.some(
        (w) => w.includes('"name":"admin"') && w.includes('"action":"built"'),
      ),
      true,
    );
    assert.strictEqual(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"action":"built"'),
      ),
      false,
    );

    hot.close();
  });

  it("does not sync new clients while a rebuild is in progress", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    compiler.emitDone(makeFakeStats());
    compiler.emitInvalid();

    const { writes } = attachClient({ handler: hot.handle });

    assert.strictEqual(
      writes.some((w) => w.includes('"action":"sync"')),
      false,
    );

    hot.close();
  });

  it("sends a sync payload to a client that connects after a build", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    // A build finishes BEFORE anyone connects.
    compiler.emitDone(makeFakeStats());

    const { writes } = attachClient({ handler: hot.handle });

    assert.strictEqual(
      writes.some((w) => w.includes('"action":"sync"')),
      true,
    );

    hot.close();
  });

  it("responds 404 instead of hanging when a client connects after close()", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    hot.close();

    /** @type {number | undefined} */
    let statusCode;
    let ended = false;
    const res = {
      writeHead: (code) => {
        statusCode = code;
      },
      end: () => {
        ended = true;
      },
    };

    hot.handle({}, res);

    assert.strictEqual(statusCode, 404);
    assert.strictEqual(ended, true);
  });

  it("does not re-send the catch-up sync to already connected clients", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes: firstWrites } = attachClient({ handler: hot.handle });

    compiler.emitDone(makeFakeStats());
    firstWrites.length = 0;

    const { writes: secondWrites } = attachClient({ handler: hot.handle });

    assert.strictEqual(
      secondWrites.some((w) => w.includes('"action":"sync"')),
      true,
    );
    assert.strictEqual(
      firstWrites.some((w) => w.includes('"action":"sync"')),
      false,
    );

    hot.close();
  });

  it("hands a new client's request to onConnect along with the client", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    /** @type {Record<string, unknown>[]} */
    const joined = [];

    hot.onConnect((client, req) => {
      joined.push({ client, req });
    });

    // The request is the whole of what a caller has to go on to decide whether
    // this client may listen: the middleware has no say in that and hands over
    // what it knows.
    const { res } = attachClient(
      { handler: hot.handle },
      { headers: { origin: "http://example.test" } },
    );

    assert.strictEqual(joined.length, 1);
    assert.strictEqual(joined[0].client, res);
    assert.strictEqual(joined[0].req.headers.origin, "http://example.test");

    hot.close();
  });

  it("lets a stream without the token through when it is not required", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, { token: { required: false } });
    /** @type {Record<string, unknown>[]} */
    const joined = [];

    hot.onConnect((client, req) => {
      joined.push(req);
    });

    attachClient({ handler: hot.handle });

    assert.strictEqual(typeof hot.token, "string");
    assert.strictEqual(joined.length, 1);

    hot.close();
  });

  it("publishes nothing to a client a subscriber closed", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    hot.onConnect((client) => {
      client.end();
    });

    // A build the client would otherwise be caught up on.
    compiler.emitDone(makeFakeStats());

    const { writes } = attachClient({ handler: hot.handle });

    // Subscribers run first, so a client turned away never sees the hashes —
    // which is the difference between refusing one and merely hanging up on it
    // afterwards.
    assert.strictEqual(
      writes.some((w) => w.includes('"action":"sync"')),
      false,
    );

    hot.close();
  });

  it("survives a subscriber that closes the middleware", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    hot.onConnect(() => {
      hot.close();
    });

    // A build to be caught up on, so the catch-up is reached at all.
    compiler.emitDone(makeFakeStats());

    // A subscriber is arbitrary code: closing from one leaves no stream to
    // publish the catch-up through.
    assert.doesNotThrow(() => attachClient({ handler: hot.handle }));
  });

  it("calls every subscriber, in the order they were added", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    /** @type {string[]} */
    const calls = [];

    hot.onConnect(() => calls.push("first"));
    hot.onConnect(() => calls.push("second"));

    attachClient({ handler: hot.handle });

    assert.deepStrictEqual(calls, ["first", "second"]);

    hot.close();
  });

  it("has no upgrade to answer over Server-Sent Events", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    // Said rather than thrown, so a caller that owns `upgrade` can pass the
    // request on to whatever else it serves.
    assert.strictEqual(hot.handleUpgrade({}, {}, Buffer.alloc(0)), false);

    hot.close();
  });

  it("pairs bundles by name when the compilation order changes", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone({
      stats: [
        makeFakeStats({ name: "app", hash: "app-1" }),
        makeFakeStats({ name: "admin", hash: "admin-1" }),
      ],
    });
    writes.length = 0;

    // Same hashes, different order — nothing actually changed.
    compiler.emitInvalid();
    compiler.emitDone({
      stats: [
        makeFakeStats({ name: "admin", hash: "admin-1" }),
        makeFakeStats({ name: "app", hash: "app-1" }),
      ],
    });

    assert.strictEqual(
      writes.some((w) => w.includes('"action":"built"')),
      false,
    );
    assert.ok(writes.filter((w) => w.includes('"action":"sync"')).length >= 2);

    hot.close();
  });

  it("falls back to compilation.name when stats name is empty", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone({
      toJson() {
        return {
          time: 1,
          hash: "h",
          warnings: [],
          errors: [],
          modules: [],
          // no `name` here
        };
      },
      compilation: { name: "child-bundle" },
    });

    assert.strictEqual(
      writes.some(
        (w) =>
          w.includes('"name":"child-bundle"') && w.includes('"action":"built"'),
      ),
      true,
    );

    hot.close();
  });

  it("warns that statsOptions is deprecated", () => {
    const warnings = [];
    const compiler = makeFakeCompiler({
      log() {},
      warn: (m) => warnings.push(m),
    });
    const hot = createHot(compiler, { statsOptions: { warnings: false } });

    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes("'hot.statsOptions' option is deprecated"));

    hot.close();
  });

  it("does not warn when statsOptions is not used", () => {
    const warnings = [];
    const compiler = makeFakeCompiler({
      log() {},
      warn: (m) => warnings.push(m),
    });
    const hot = createHot(compiler, {});

    assert.strictEqual(warnings.length, 0);

    hot.close();
  });

  it("warns that progress is deprecated", () => {
    const warnings = [];
    const compiler = makeFakeCompiler({
      log() {},
      warn: (m) => warnings.push(m),
    });

    compiler.webpack = {
      ProgressPlugin: class {
        apply() {}
      },
    };

    const hot = createHot(compiler, { progress: true });

    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes("'hot.progress' option is deprecated"));

    hot.close();
  });

  it("forwards custom statsOptions to stats.toJson", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {
      statsOptions: { modules: true, ids: true },
    });
    attachClient({ handler: hot.handle });

    /** @type {Record<string, unknown>} */
    let receivedOptions;

    compiler.emitDone({
      toJson(statsOptions) {
        receivedOptions = statsOptions;
        return {
          time: 1,
          hash: "h",
          warnings: [],
          errors: [],
          modules: [],
        };
      },
      compilation: undefined,
    });

    assert.strictEqual(receivedOptions.modules, true);
    assert.strictEqual(receivedOptions.ids, true);

    hot.close();
  });

  it("publishes throttled progress events when progress is enabled", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {Record<string, unknown>} handler handler */
        constructor(handler) {
          progressHandler = handler;
        }

        apply() {}
      },
    };

    const hot = createHot(compiler, { progress: true });
    const { writes } = attachClient({ handler: hot.handle });

    progressHandler(0.1, "building");
    // Same rounded percent — must be skipped.
    progressHandler(0.101, "building");
    progressHandler(0.5, "sealing");

    const progressWrites = writes.filter((w) =>
      w.includes('"action":"progress"'),
    );

    assert.strictEqual(progressWrites.length, 2);
    assert.strictEqual(
      progressWrites.some((w) => w.includes('"percent":10')),
      true,
    );
    assert.strictEqual(
      progressWrites.some(
        (w) => w.includes('"percent":50') && w.includes('"message":"sealing"'),
      ),
      true,
    );

    hot.close();
  });

  it("resets the progress throttle when a new build starts", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {Record<string, unknown>} handler handler */
        constructor(handler) {
          progressHandler = handler;
        }

        apply() {}
      },
    };

    const hot = createHot(compiler, { progress: true });
    const { writes } = attachClient({ handler: hot.handle });

    progressHandler(1, "done");
    writes.length = 0;

    // A new build whose first report rounds to the same percent must still
    // be published.
    compiler.emitInvalid();
    progressHandler(1, "done");

    assert.strictEqual(
      writes.some((w) => w.includes('"action":"progress"')),
      true,
    );

    hot.close();
  });

  it("does not publish progress events after close()", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {Record<string, unknown>} handler handler */
        constructor(handler) {
          progressHandler = handler;
        }

        apply() {}
      },
    };

    const hot = createHot(compiler, { progress: true });
    const { writes } = attachClient({ handler: hot.handle });

    hot.close();
    writes.length = 0;
    progressHandler(0.5, "sealing");

    assert.strictEqual(writes.length, 0);
  });

  it("stops publishing after close() even if the compiler still emits", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    hot.close();
    writes.length = 0;

    // After close, the tap callbacks remain registered (tapable does not
    // support removal), but they must noop instead of writing to clients.
    compiler.emitInvalid();
    compiler.emitDone(makeFakeStats());

    assert.strictEqual(writes.length, 0);
  });
});

describe("createHot over a WebSocket", () => {
  /** @type {(() => Promise<void>)[]} */
  let cleanups = [];

  // Registered rather than left to each test, so a failing assertion still
  // tears the server down instead of leaving the run hanging on it.
  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }

    cleanups = [];
  });

  /**
   * Stand up an HTTP server with a `ws` hot instance attached to it.
   * @param {import("webpack").Compiler} compiler fake compiler
   * @param {Record<string, unknown>=} options extra hot options
   * @param {((hot: Record<string, unknown>, server: Record<string, unknown>) => void)=} connect_ wire the endpoint to the server, instead of `attach`
   * @returns {Promise<{ hot: Record<string, unknown>, url: string, stop: () => Promise<void> }>} the running endpoint
   */
  async function serveOverWs(compiler, options = {}, connect_ = undefined) {
    const hot = createHot(compiler, { transport: "ws", ...options });
    const server = http.createServer((req, res) => {
      hot.handle(req, res);
    });

    // `attach` unless the test wants to own the server's `upgrade` event, the
    // way a server that has its own rules about who may connect does.
    if (connect_) {
      connect_(hot, server);
    } else {
      hot.attach(server);
    }

    await new Promise((resolve) => {
      server.listen(0, resolve);
    });

    const { port } = server.address();

    const stop = async () => {
      hot.close();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    };

    cleanups.push(stop);

    // The injected client is handed the token through its entry query, so a
    // test client carries it the same way whenever one was asked for. The
    // tests that are about the token build their own url.
    const token = hot.token ? `?token=${encodeURIComponent(hot.token)}` : "";

    return { hot, url: `ws://127.0.0.1:${port}${hot.path}${token}`, stop };
  }

  /**
   * Connect a client and collect the payloads it is sent.
   * @param {string} url url to connect to
   * @param {Record<string, unknown>=} headers request headers to connect with
   * @returns {Promise<{ socket: Record<string, unknown>, messages: string[] }>} the open client
   */
  async function connect(url, headers) {
    const { WebSocket } = require("ws");

    const socket = new WebSocket(url, headers ? { headers } : undefined);
    /** @type {string[]} */
    const messages = [];

    socket.on("message", (data) => messages.push(data.toString()));

    cleanups.push(async () => {
      socket.terminate();
    });

    await new Promise((resolve, reject) => {
      // A server which never answers the upgrade leaves the socket pending
      // rather than erroring, so the wait is bounded here.
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error(`timed out connecting to ${url}`));
      }, 5000);

      socket.on("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    return { socket, messages };
  }

  /**
   * @param {() => boolean} predicate what to wait for
   * @returns {Promise<void>} resolves once the predicate holds
   */
  async function until(predicate) {
    const deadline = Date.now() + 5000;

    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error("timed out");
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
  }

  it("logs that the events are served over a WebSocket", async () => {
    const messages = [];
    const compiler = makeFakeCompiler({
      log: (message) => messages.push(message),
      error: () => {},
    });

    await serveOverWs(compiler, { path: "/__hmr" });

    assert.ok(
      messages.includes(
        'Hot module replacement enabled, serving events at "/__hmr" over a WebSocket',
      ),
    );
  });

  it("publishes a build to a connected client", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);
    const { messages } = await connect(endpoint.url);

    compiler.emitDone(makeFakeStats());
    await until(() => messages.length > 0);

    // The same payloads the SSE transport publishes, without its `data:` frame.
    assert.strictEqual(JSON.parse(messages[0]).action, "built");
  });

  it("catches a client up with sync when it joins after a build", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);

    compiler.emitDone(makeFakeStats({ hash: "joined-late" }));

    const { messages } = await connect(endpoint.url);

    await until(() => messages.length > 0);

    // A client that missed the build still has to learn the current hash, or
    // it can never apply the next update.
    const sync = JSON.parse(messages[0]);

    assert.strictEqual(sync.action, "sync");
    assert.strictEqual(sync.hash, "joined-late");
  });

  it("answers a plain request on the path with 426 rather than a stream", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);
    const url = endpoint.url.replace("ws://", "http://");

    const response = await fetch(url);

    // Nothing but an upgrade can speak this transport, so a client which asked
    // for the path over plain HTTP is told so instead of being left hanging.
    // The built-in WebSocket stream has no `handler` of its own — this is the
    // answer `createHot` gives for any transport that does not serve requests.
    assert.strictEqual(response.status, 426);
    assert.strictEqual(await response.text(), "Upgrade Required");
  });

  it("stops answering upgrades once closed", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);

    endpoint.hot.close();

    await assert.rejects(
      connect(endpoint.url),
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );
  });

  it("hands the upgraded request to onConnect along with the client", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);
    /** @type {Record<string, unknown>[]} */
    const joined = [];

    endpoint.hot.onConnect((client, req) => {
      joined.push(req);
    });

    await connect(endpoint.url);
    await until(() => joined.length > 0);

    // Same as the Server-Sent Events stream: the request a client arrived
    // with, headers and all, so a caller can judge it. Read off the url rather
    // than stripped out of it, so the token query does not end up in the
    // expected host.
    assert.strictEqual(joined[0].headers.host, new URL(endpoint.url).host);
  });

  it("publishes nothing to a client a subscriber closed", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);

    endpoint.hot.onConnect((client) => {
      client.close();
    });

    compiler.emitDone(makeFakeStats({ hash: "turned-away" }));

    const { socket, messages } = await connect(endpoint.url);

    await until(() => socket.readyState !== socket.OPEN);

    assert.deepStrictEqual(messages, []);
  });

  it("answers one upgrade for a server that owns its own upgrade event", async () => {
    const compiler = makeFakeCompiler();
    /** @type {boolean[]} */
    const answered = [];
    const endpoint = await serveOverWs(compiler, {}, (hot, server) => {
      server.on("upgrade", (req, socket, head) => {
        answered.push(hot.handleUpgrade(req, socket, head));
      });
    });

    compiler.emitDone(makeFakeStats({ hash: "own-upgrade" }));

    const { messages } = await connect(endpoint.url);

    await until(() => messages.length > 0);

    // Nothing was attached: the server called in, and the endpoint works the
    // same — which is what lets a server decide each upgrade for itself.
    assert.deepStrictEqual(answered, [true]);
    assert.strictEqual(JSON.parse(messages[0]).hash, "own-upgrade");
  });

  it("declines an upgrade meant for another endpoint on the same server", async () => {
    const compiler = makeFakeCompiler();
    /** @type {boolean[]} */
    const answered = [];
    const endpoint = await serveOverWs(compiler, {}, (hot, server) => {
      server.on("upgrade", (req, socket, head) => {
        answered.push(hot.handleUpgrade(req, socket, head));

        // What a server would do with an upgrade nobody claimed.
        if (!answered.at(-1)) {
          socket.destroy();
        }
      });
    });
    const elsewhere = `${endpoint.url.replace(endpoint.hot.path, "")}/somewhere-else`;

    await assert.rejects(
      connect(elsewhere),
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );

    // The same listener, the endpoint's own path: declining is about which
    // request it is, not a refusal to answer at all.
    compiler.emitDone(makeFakeStats({ hash: "still-answers" }));

    const { messages } = await connect(endpoint.url);

    await until(() => messages.length > 0);

    assert.deepStrictEqual(answered, [false, true]);
    assert.strictEqual(JSON.parse(messages[0]).hash, "still-answers");
  });

  // The `cors` option reaches this transport too, and the only way it can be
  // honoured on this wire is by refusing the upgrade: a handshake is not
  // subject to CORS, so a browser sends `Origin` and pays no attention to what
  // comes back. Refused before the handshake completes, so nothing is ever
  // published to a client that should not have one.
  describe("the token", () => {
    // Off by default on both transports: a token only reaches the browser on
    // the entry the middleware adds, and there are several ways for no entry
    // to be added — so requiring one by default would refuse every client of
    // a setup that wired itself.
    it("is required of nobody by default", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler());

      assert.strictEqual(endpoint.hot.token, false);

      const { socket } = await connect(endpoint.url);

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("is minted per run when it is turned on", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });

      assert.strictEqual(typeof endpoint.hot.token, "string");
      assert.ok(endpoint.hot.token.length > 8);

      const second = await serveOverWs(makeFakeCompiler(), { token: true });

      assert.notStrictEqual(second.hot.token, endpoint.hot.token);
    });

    it("refuses a handshake that carries none", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await assert.rejects(connect(withoutToken), {
        message: "Unexpected server response: 403",
      });
    });

    it("refuses a handshake that carries the wrong one", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const wrong = endpoint.url.replace(/\?token=.*$/, "?token=not-the-token");

      await assert.rejects(connect(wrong), {
        message: "Unexpected server response: 403",
      });
    });

    it("refuses one that is right apart from its length", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const truncated = endpoint.url.slice(0, -1);

      await assert.rejects(connect(truncated), {
        message: "Unexpected server response: 403",
      });
    });

    it("takes a token of your own, for a client you wrote", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: "a-token-of-my-own",
      });

      assert.strictEqual(endpoint.hot.token, "a-token-of-my-own");

      const { socket } = await connect(endpoint.url);

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("requires none when it is turned off", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: false });

      assert.strictEqual(endpoint.hot.token, false);

      const { socket } = await connect(endpoint.url);

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    // `required: false` is for a server that weighs the token itself, in
    // `onConnect`, against policy of its own: the token is minted and handed
    // over as usual, and the endpoint lets the handshake through either way.
    it("is handed over but not required with `required: false`", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { required: false },
      });

      assert.strictEqual(typeof endpoint.hot.token, "string");
      assert.strictEqual(endpoint.hot.tokenRequired, false);

      /** @type {Record<string, unknown>[]} */
      const joined = [];

      endpoint.hot.onConnect((client, req) => {
        joined.push(req);
      });

      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");
      const { socket } = await connect(withoutToken);

      assert.strictEqual(socket.readyState, socket.OPEN);

      await connect(endpoint.url);
      await until(() => joined.length > 1);

      // What `onConnect` gets to compare: the token the client carried.
      const carried = joined.map((req) =>
        new URL(req.url, "http://localhost").searchParams.get("token"),
      );

      assert.deepStrictEqual(carried, [null, endpoint.hot.token]);
    });

    it("takes a value of your own that is not required", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { value: "a-token-of-my-own", required: false },
      });

      assert.strictEqual(endpoint.hot.token, "a-token-of-my-own");
      assert.strictEqual(endpoint.hot.tokenRequired, false);
    });

    it("is required with the object form by default", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: {} });

      assert.strictEqual(typeof endpoint.hot.token, "string");
      assert.strictEqual(endpoint.hot.tokenRequired, true);

      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await assert.rejects(connect(withoutToken), {
        message: "Unexpected server response: 403",
      });
    });

    it("is required of nobody with `value: false`", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { value: false },
      });

      assert.strictEqual(endpoint.hot.token, false);
      assert.strictEqual(endpoint.hot.tokenRequired, false);
    });

    // The token is checked before the origin, so a caller without one learns
    // nothing about which origins the endpoint would have allowed.
    it("is checked before the origin", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: true,
        cors: "https://allowed.example",
      });
      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await assert.rejects(
        connect(withoutToken, { origin: "https://allowed.example" }),
        { message: "Unexpected server response: 403" },
      );
    });
  });

  describe("the cross-origin grant", () => {
    it("refuses an origin the default does not allow", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler());

      await assert.rejects(
        connect(endpoint.url, { origin: "https://evil.example" }),
        { message: "Unexpected server response: 403" },
      );
    });

    it("allows another origin on the same machine", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler());
      const { socket } = await connect(endpoint.url, {
        origin: "http://localhost:3000",
      });

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("allows a client that sent no origin at all", async () => {
      // Which is every client that is not a browser — a Node client, a
      // proxy's health check, this test. Browsers always send one.
      const endpoint = await serveOverWs(makeFakeCompiler());
      const { socket } = await connect(endpoint.url);

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("allows the origin it was addressed as, whatever the option says", async () => {
      // The page the middleware is serving. `EventSource` gets this for free,
      // since the browser knows a same-origin read needs no grant; an upgrade
      // has to work it out from the request.
      const endpoint = await serveOverWs(makeFakeCompiler(), { cors: false });
      const { port } = new URL(endpoint.url.replace("ws:", "http:"));
      const { socket } = await connect(endpoint.url, {
        origin: `http://127.0.0.1:${port}`,
      });

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("refuses every other origin once cors is off", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { cors: false });

      await assert.rejects(
        connect(endpoint.url, { origin: "http://localhost:3000" }),
        { message: "Unexpected server response: 403" },
      );
    });

    it("allows an origin the option names", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        cors: ["https://app.test"],
      });
      const { socket } = await connect(endpoint.url, {
        origin: "https://app.test",
      });

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("answers the refusal rather than dropping the socket", async () => {
      // A socket destroyed without a response reads to the client as the
      // server going away, and a client that reconnects would do it forever.
      const endpoint = await serveOverWs(makeFakeCompiler());

      await assert.rejects(
        connect(endpoint.url, { origin: "https://evil.example" }),
        /403/,
      );
    });

    it("refuses through handleUpgrade as well", async () => {
      // Which is the path a server that owns its own `upgrade` event takes —
      // so the option holds there too, and such a server sets `cors` to say
      // otherwise.
      const endpoint = await serveOverWs(
        makeFakeCompiler(),
        {},
        (hot, server) => {
          server.on("upgrade", (req, socket, head) => {
            hot.handleUpgrade(req, socket, head);
          });
        },
      );

      await assert.rejects(
        connect(endpoint.url, { origin: "https://evil.example" }),
        { message: "Unexpected server response: 403" },
      );
    });
  });

  it("lets the server refuse a client before the handshake", async () => {
    const compiler = makeFakeCompiler();
    // `cors: true` leaves the server's rule the only one, which is how a
    // server that owns the upgrade and has its own policy uses this.
    const endpoint = await serveOverWs(
      compiler,
      { cors: true },
      (hot, server) => {
        server.on("upgrade", (req, socket, head) => {
          if (req.headers.origin !== "http://allowed.test") {
            socket.destroy();

            return;
          }

          hot.handleUpgrade(req, socket, head);
        });
      },
    );

    await assert.rejects(
      connect(endpoint.url),
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );

    const { messages } = await connect(endpoint.url, {
      origin: "http://allowed.test",
    });

    compiler.emitDone(makeFakeStats());
    await until(() => messages.length > 0);

    assert.strictEqual(JSON.parse(messages[0]).action, "built");
  });

  // `hot.ws` is handed to the `ws` server, which is how webpack-dev-server's
  // `webSocketServer.options` keep working now the socket is this package's: a
  // port or a server of its own, and anything else `ws` takes.
  describe("with options for the ws server", () => {
    /**
     * A port nothing is listening on.
     * @returns {Promise<number>} the port
     */
    async function freePort() {
      const probe = http.createServer();

      await new Promise((resolve) => {
        probe.listen(0, "127.0.0.1", resolve);
      });

      const { port } = probe.address();

      await new Promise((resolve) => {
        probe.close(resolve);
      });

      return port;
    }

    /**
     * Stand up an endpoint that listens on a port of its own.
     * @param {import("webpack").Compiler} compiler fake compiler
     * @param {Record<string, unknown>=} options extra hot options
     * @returns {Promise<{ hot: Record<string, unknown>, url: string, port: number }>} the endpoint
     */
    async function serveOnOwnPort(compiler, options = {}) {
      const port = await freePort();
      const hot = createHot(compiler, {
        transport: "ws",
        ...options,
        ws: { host: "127.0.0.1", port, ...options.ws },
      });

      cleanups.push(async () => {
        hot.close();
      });

      // `ws` binds as it is constructed, which is not synchronous.
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });

      return { hot, url: `ws://127.0.0.1:${port}${hot.path}`, port };
    }

    it("listens on a port of its own", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);

      compiler.emitDone(makeFakeStats({ hash: "own-port" }));

      const { messages } = await connect(endpoint.url);

      await until(() => messages.length > 0);

      assert.strictEqual(JSON.parse(messages[0]).hash, "own-port");
    });

    it("answers nothing on the server it is handed when it has a port of its own", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);
      const fakeSocket = {
        write: () => {
          throw new Error("must not answer");
        },
        destroy: () => {
          throw new Error("must not answer");
        },
      };

      assert.strictEqual(
        endpoint.hot.handleUpgrade(
          { url: endpoint.hot.path, headers: { upgrade: "websocket" } },
          fakeSocket,
          Buffer.alloc(0),
        ),
        false,
      );
    });

    it("listens on a server of its own", async () => {
      const compiler = makeFakeCompiler();
      const server = http.createServer();

      await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });

      const hot = createHot(compiler, { transport: "ws", ws: { server } });

      cleanups.push(async () => {
        hot.close();
        await new Promise((resolve) => {
          server.close(resolve);
        });
      });

      compiler.emitDone(makeFakeStats({ hash: "own-server" }));

      const { messages } = await connect(
        `ws://127.0.0.1:${server.address().port}${hot.path}`,
      );

      await until(() => messages.length > 0);

      assert.strictEqual(JSON.parse(messages[0]).hash, "own-server");
    });

    it("hands everything else to ws", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOverWs(compiler, {
        ws: {
          handleProtocols: (protocols) =>
            protocols.has("second") ? "second" : false,
        },
      });

      const { WebSocket } = require("ws");

      const socket = new WebSocket(endpoint.url, ["first", "second"]);

      cleanups.push(async () => {
        socket.terminate();
      });

      await new Promise((resolve, reject) => {
        socket.on("open", resolve);
        socket.on("error", reject);
      });

      assert.strictEqual(socket.protocol, "second");
    });

    it("keeps the endpoint's path whatever the ws options say", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler, {
        path: "/__hmr",
        ws: { path: "/elsewhere" },
      });

      compiler.emitDone(makeFakeStats({ hash: "path-kept" }));

      const { messages } = await connect(endpoint.url);

      await until(() => messages.length > 0);

      assert.ok(endpoint.url.includes("/__hmr"));
      assert.strictEqual(JSON.parse(messages[0]).hash, "path-kept");
    });

    it("refuses an origin the option does not allow on its own port too", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);

      await assert.rejects(
        connect(endpoint.url, { Origin: "https://evil.example" }),
        /Unexpected server response: 403/,
      );
    });

    it("requires the token on its own port too", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler, { token: "secret" });

      await assert.rejects(
        connect(endpoint.url),
        /Unexpected server response: 403/,
      );

      const { socket } = await connect(`${endpoint.url}?token=secret`);

      assert.strictEqual(socket.readyState, socket.OPEN);
    });

    it("asks a verifyClient of the developer's own after its own checks", async () => {
      const compiler = makeFakeCompiler();
      /** @type {string[]} */
      const asked = [];
      const endpoint = await serveOnOwnPort(compiler, {
        ws: {
          verifyClient: (info) => {
            asked.push(info.req.url);

            return !info.req.url.includes("deny");
          },
        },
      });

      await assert.rejects(
        connect(`${endpoint.url}?deny=1`),
        /Unexpected server response: 401/,
      );

      const { socket } = await connect(endpoint.url);

      assert.strictEqual(socket.readyState, socket.OPEN);
      assert.strictEqual(asked.length, 2);
    });

    it("waits for a verifyClient that answers through its callback", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler, {
        ws: {
          verifyClient: (info, done) => {
            setTimeout(() => done(false, 418), 10);
          },
        },
      });

      await assert.rejects(
        connect(endpoint.url),
        /Unexpected server response: 418/,
      );
    });

    it("never reaches the developer's verifyClient for a refused origin", async () => {
      const compiler = makeFakeCompiler();
      let asked = false;
      const endpoint = await serveOnOwnPort(compiler, {
        ws: {
          verifyClient: () => {
            asked = true;

            return true;
          },
        },
      });

      await assert.rejects(
        connect(endpoint.url, { Origin: "https://evil.example" }),
        /Unexpected server response: 403/,
      );
      assert.strictEqual(asked, false);
    });

    it("stops listening on its own port once closed", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);

      endpoint.hot.close();

      await assert.rejects(
        connect(endpoint.url),
        /timed out connecting|ECONNREFUSED|socket hang up/,
      );
    });
  });
});

describe("createHot over a transport of your own", () => {
  /**
   * The smallest thing `createHot` will publish through: it keeps the payloads
   * in an array rather than putting them on a wire.
   * @returns {Record<string, unknown>} a recording client stream
   */
  function createRecordingStream() {
    /** @type {Record<string, unknown>[]} */
    const clients = [];
    /** @type {Record<string, unknown>[]} */
    const published = [];
    /** @type {Record<string, unknown>} */
    let onConnectFn;

    return {
      clients,
      published,
      close() {},
      connect(client) {
        clients.push(client);
        onConnectFn(client);
      },
      handler() {},
      hasClients: () => clients.length > 0,
      onConnect(fn) {
        onConnectFn = fn;
      },
      publish(payload) {
        published.push(payload);
      },
      publishTo(client, payload) {
        client.sent.push(payload);
      },
    };
  }

  it("publishes to one client when given one, and to nobody for a missing one", () => {
    const compiler = makeFakeCompiler();
    const stream = createRecordingStream();
    const hot = createHot(compiler, { transport: () => stream });
    const one = { sent: [] };
    const other = { sent: [] };

    stream.connect(one);
    stream.connect(other);
    one.sent.length = 0;
    other.sent.length = 0;
    stream.published.length = 0;

    hot.publish({ action: "error", message: "for one" }, one);
    // Said, even as `undefined`, is one client: not every one.
    hot.publish({ action: "error", message: "for nobody" }, undefined);
    // The deprecated spelling still goes the same way.
    hot.publishTo(other, { action: "error", message: "for the other" });

    assert.deepStrictEqual(one.sent, [{ action: "error", message: "for one" }]);
    assert.deepStrictEqual(other.sent, [
      { action: "error", message: "for the other" },
    ]);
    assert.deepStrictEqual(stream.published, []);

    hot.publish({ action: "reload" });

    assert.deepStrictEqual(stream.published, [{ action: "reload" }]);

    hot.close();
  });

  it("publishes through it instead of the built-in transports", () => {
    const compiler = makeFakeCompiler();
    const stream = createRecordingStream();
    const hot = createHot(compiler, { transport: () => stream });

    stream.connect({ sent: [] });
    compiler.emitDone(makeFakeStats());

    assert.ok(stream.published.map((p) => p.action).includes("built"));

    hot.close();
  });

  it("catches a client up on the build as it was, whatever the transport did with it", () => {
    const compiler = makeFakeCompiler();
    const stream = createRecordingStream();
    const { publish } = stream;

    // A transport is free to do what it likes with a payload once it has it.
    stream.publish = (payload) => {
      publish(payload);
      payload.errors.length = 0;
      payload.warnings.length = 0;
    };

    const hot = createHot(compiler, { transport: () => stream });

    stream.connect({ sent: [] });
    compiler.emitDone(makeFakeStats({ errors: ["broken"], warnings: ["odd"] }));

    const client = { sent: [] };

    stream.connect(client);

    assert.strictEqual(client.sent.length, 1);
    assert.strictEqual(client.sent[0].action, "sync");
    assert.deepStrictEqual(client.sent[0].errors, ["broken"]);
    assert.deepStrictEqual(client.sent[0].warnings, ["odd"]);

    hot.close();
  });

  it("is handed the resolved path and heartbeat", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let received;
    const hot = createHot(compiler, {
      heartbeat: 1234,
      path: "/__custom",
      transport: (options) => {
        received = options;

        return createRecordingStream();
      },
    });

    // Resolved, not raw: a transport should not have to re-apply the defaults.
    // `cors` and `token` come through too, so a transport of your own can
    // enforce the same two rules the built-in ones do.
    assert.deepStrictEqual(received, {
      cors: undefined,
      heartbeat: 1234,
      path: "/__custom",
      token: false,
    });

    hot.close();
  });

  it("catches a late joiner up with sync, the same as the built-in ones", () => {
    const compiler = makeFakeCompiler();
    const stream = createRecordingStream();
    const hot = createHot(compiler, { transport: () => stream });

    compiler.emitDone(makeFakeStats({ hash: "late" }));

    const client = { sent: [] };

    stream.connect(client);

    assert.strictEqual(client.sent.length, 1);
    assert.strictEqual(client.sent[0].action, "sync");
    assert.strictEqual(client.sent[0].hash, "late");

    hot.close();
  });

  it("keeps the optional ws dependency out of the published types", () => {
    const fs = require("node:fs");
    const path = require("node:path");

    const declarations = fs.readFileSync(
      path.resolve(__dirname, "../types/hot.d.ts"),
      "utf8",
    );

    // `types/index.d.ts` reaches these, so an `import("ws")` here is loaded by
    // every consumer — including one on Server-Sent Events, who has no reason
    // to have `@types/ws` installed, and whose build then fails outright.
    assert.doesNotMatch(declarations, /\bimport\("ws"\)/);
  });

  it("names what a returned object is missing rather than failing later", () => {
    const compiler = makeFakeCompiler();

    // Publishing through a half-built stream would throw from whichever call
    // it lacks, a long way from the option that built it.
    assert.throws(
      () => createHot(compiler, { transport: () => ({ publish() {} }) }),
      {
        message:
          "The 'hot.transport' function must return a client stream, which is missing: close, onConnect, publishTo.",
      },
    );
  });

  it("treats a transport returning nothing the same way", () => {
    const compiler = makeFakeCompiler();

    assert.throws(
      () => createHot(compiler, { transport: () => undefined }),
      /must return a client stream, which is missing: close, onConnect/,
    );
  });

  it("accepts a transport that only does what a transport must", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>[]} */
    const published = [];

    // `handler` and `hasClients` are not a transport's job: one is meaningless
    // unless it is served over HTTP, the other an optimization it can make
    // inside `publish`.
    const hot = createHot(compiler, {
      transport: () => ({
        close() {},
        onConnect() {},
        publish(payload) {
          published.push(payload);
        },
        publishTo() {},
      }),
    });

    hot.publish({ action: "built" });

    assert.deepStrictEqual(published, [{ action: "built" }]);

    hot.close();
  });

  it("rejects an optional method that is not callable", () => {
    const compiler = makeFakeCompiler();

    // Absent is the supported case; present and not callable would pass
    // startup and throw from the endpoint instead, which is the failure this
    // validation exists to prevent.
    assert.throws(
      () =>
        createHot(compiler, {
          transport: () => ({
            close() {},
            onConnect() {},
            publish() {},
            publishTo() {},
            handler: true,
          }),
        }),
      {
        message:
          "The 'hot.transport' function returned a client stream whose optional method is not callable: handler.",
      },
    );
  });

  it("names every optional method that is not callable", () => {
    const compiler = makeFakeCompiler();

    assert.throws(
      () =>
        createHot(compiler, {
          transport: () => ({
            close() {},
            onConnect() {},
            publish() {},
            publishTo() {},
            handler: true,
            hasClients: 1,
          }),
        }),
      /optional methods are not callable: handler, hasClients\./,
    );
  });

  it("calls a transport's handler as its own method", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let receiver;

    const hot = createHot(compiler, {
      transport: () => ({
        name: "mine",
        close() {},
        onConnect() {},
        publish() {},
        publishTo() {},
        // Reaching for `this` is how a stream written as an object literal
        // gets at its own state, and it worked before `handler` was optional.
        handler(req, res) {
          receiver = this.name;
          res.end();
        },
      }),
    });

    hot.handle({ url: "/__webpack_hmr" }, { end() {} }, () => {});

    assert.strictEqual(receiver, "mine");

    hot.close();
  });

  it("publishes progress to a transport that does not answer hasClients", () => {
    const compiler = makeFakeCompiler();
    /** @type {Record<string, unknown>} */
    let progressHandler;
    /** @type {Record<string, unknown>[]} */
    const published = [];

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {Record<string, unknown>} handler handler */
        constructor(handler) {
          progressHandler = handler;
        }

        apply() {}
      },
    };

    const hot = createHot(compiler, {
      progress: true,
      transport: () => ({
        close() {},
        onConnect() {},
        publish(payload) {
          published.push(payload);
        },
        publishTo() {},
      }),
    });

    progressHandler(0.25, "building");

    // `hasClients` is what skips building a payload nobody will read. A
    // transport that does not offer it is asked to publish and decides for
    // itself, rather than being treated as having no clients at all.
    assert.deepStrictEqual(published, [
      { action: "progress", percent: 25, message: "building" },
    ]);

    hot.close();
  });
});
