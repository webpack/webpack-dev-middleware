import http from "node:http";
import path from "node:path";

import { problemLine } from "../client-src/problem";
import createHot, {
  createEventStream,
  formatErrors,
  toBundles,
} from "../src/hot";
// `pathMatch` lives with the other request helpers now; the endpoint it routes
// to is still what these cases are about, so they stay here.
import { CORS_LOCAL_ORIGINS, pathMatch } from "../src/utils";

jest.spyOn(globalThis.console, "log").mockImplementation();

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_OBJECT */

/** @type {EXPECTED_OBJECT} */
const noopLogger = { log() {}, warn() {} };

/**
 * Build a minimal compiler-like object so we can drive `invalid`/`done` from
 * the test without spinning up webpack.
 * @param {EXPECTED_OBJECT=} logger logger returned by getInfrastructureLogger
 * @returns {{ hooks: EXPECTED_OBJECT, emitInvalid: () => void, emitDone: (stats: EXPECTED_OBJECT) => void }} fake compiler
 */
function makeFakeCompiler(logger = noopLogger) {
  const invalidTaps = [];
  const doneTaps = [];
  return {
    hooks: {
      invalid: { tap: (_name, fn) => invalidTaps.push(fn) },
      done: { tap: (_name, fn) => doneTaps.push(fn) },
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
 * @param {EXPECTED_OBJECT=} overrides field overrides applied on top of the defaults
 * @returns {EXPECTED_OBJECT} fake stats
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
 * @param {EXPECTED_OBJECT} eventStream stream returned by createEventStream or hot instance
 * @param {{ httpVersion?: string }=} reqOverrides overrides for the fake req
 * @returns {{ res: EXPECTED_OBJECT, writes: string[], headers: EXPECTED_OBJECT }} captured state
 */
function attachClient(eventStream, reqOverrides = {}) {
  const writes = [];
  /** @type {EXPECTED_OBJECT | undefined} */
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
      expect(pathMatch("/__webpack_hm%72", "/__webpack_hmr")).toBe(false);
      expect(pathMatch("/__web\tpack_hmr", "/__webpack_hmr")).toBe(true);
      expect(pathMatch("/__web\npack_hmr?x=1", "/__webpack_hmr")).toBe(true);
    });

    it("turns down a url without the path's last segment at once", () => {
      expect(pathMatch("/main.js", "/__webpack_hmr")).toBe(false);
      expect(pathMatch("/assets/main.js?v=1", "/hmr/events")).toBe(false);
    });

    it("matches a path written with percent-encoding that parsing adds", () => {
      expect(pathMatch('/hmr"events', "/hmr%22events")).toBe(true);
      expect(pathMatch("/hmr%22events", "/hmr%22events")).toBe(true);
      expect(pathMatch("/main.js", "/hmr%22events")).toBe(false);
    });

    it("parses a url that holds the segment elsewhere", () => {
      expect(pathMatch("/x?__webpack_hmr", "/__webpack_hmr")).toBe(false);
      expect(pathMatch("/a/../__webpack_hmr", "/__webpack_hmr")).toBe(true);
    });

    it("matches exact pathname", () => {
      expect(pathMatch("/__webpack_hmr", "/__webpack_hmr")).toBe(true);
    });

    it("strips query string", () => {
      expect(pathMatch("/__webpack_hmr?name=app", "/__webpack_hmr")).toBe(true);
    });

    it("returns false on mismatch", () => {
      expect(pathMatch("/bundle.js", "/__webpack_hmr")).toBe(false);
    });

    it("returns false when the path has a trailing segment", () => {
      expect(pathMatch("/__webpack_hmr/extra", "/__webpack_hmr")).toBe(false);
    });

    it("strips a fragment", () => {
      expect(pathMatch("/__webpack_hmr#section", "/__webpack_hmr")).toBe(true);
    });

    it("matches absolute urls by pathname", () => {
      expect(
        pathMatch(
          "http://localhost:3000/__webpack_hmr?name=app",
          "/__webpack_hmr",
        ),
      ).toBe(true);
    });

    it("does not mistake a protocol-relative host for a pathname", () => {
      expect(pathMatch("//__webpack_hmr", "/__webpack_hmr")).toBe(false);
    });

    it("returns false when url is undefined", () => {
      expect(pathMatch(undefined, "/__webpack_hmr")).toBe(false);
    });

    it("returns false on malformed urls without throwing", () => {
      expect(pathMatch("http://[bad", "/__webpack_hmr")).toBe(false);
    });
  });

  describe("formatErrors", () => {
    it("returns an empty array when input is empty", () => {
      expect(formatErrors([])).toEqual([]);
    });

    it("passes through string errors unchanged", () => {
      expect(formatErrors(["boom"])).toEqual(["boom"]);
    });

    it("formats webpack 5 error objects", () => {
      expect(
        formatErrors([{ moduleName: "./foo.js", loc: "1:1", message: "boom" }]),
      ).toEqual(["./foo.js 1:1\nboom"]);
    });

    it("says only the message when webpack named no module", () => {
      // Not `" \nboom"`: the overlay reads the first line as the heading, so
      // a line holding a single space is a heading with nothing in it.
      expect(formatErrors([{ message: "boom" }])).toEqual(["boom"]);
      expect(formatErrors([{ loc: "main", message: "boom" }])).toEqual([
        "boom",
      ]);
    });

    it("puts the module first and the loaders that built it after", () => {
      expect(
        formatErrors([
          { moduleName: "babel-loader!./foo.js", loc: "1:1", message: "boom" },
        ]),
      ).toEqual(["./foo.js (babel-loader!./foo.js) 1:1\nboom"]);
    });

    it("names the file as well, when webpack named a different one", () => {
      expect(
        formatErrors([
          { moduleName: "./foo.js", file: "./bar.js", message: "boom" },
        ]),
      ).toEqual(["./foo.js (./bar.js)\nboom"]);
    });

    it("does not name the same file twice", () => {
      expect(
        formatErrors([
          { moduleName: "./foo.js", file: "./foo.js", message: "boom" },
        ]),
      ).toEqual(["./foo.js\nboom"]);
      expect(formatErrors([{ file: "./foo.js", message: "boom" }])).toEqual([
        "./foo.js\nboom",
      ]);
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

      expect(formatErrors(errors)).toEqual(errors.map(problemLine));
    });
  });

  describe("toBundles", () => {
    it("reports one bundle for a single compilation", () => {
      expect(toBundles(makeFakeStats({ name: "app" }), undefined)).toEqual([
        expect.objectContaining({ name: "app", hash: "abc" }),
      ]);
    });

    it("reports the compilation itself when it has neither modules nor children", () => {
      expect(
        toBundles(
          makeFakeStats({ modules: undefined, name: "app" }),
          undefined,
        ),
      ).toEqual([expect.objectContaining({ name: "app", hash: "abc" })]);
    });

    it("publishes the compilation's own hash, not a child compilation's", () => {
      const stats = makeFakeStats({
        hash: "parent",
        children: [{ name: "child-one", hash: "child" }],
      });

      // `children` is forced off, but a plugin's child compilation must not
      // reach the payload even when webpack reports one: the client compares
      // the hash it is given against its own bundle's.
      expect(toBundles(stats, { children: true })).toEqual([
        expect.objectContaining({ hash: "parent" }),
      ]);
    });

    it("takes the payload's diagnostics from the stats option", () => {
      /** @type {EXPECTED_OBJECT} */
      let requested;
      /** @type {EXPECTED_OBJECT} */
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

      toBundles(
        /** @type {EXPECTED_OBJECT} */ (stats),
        undefined,
        "errors-only",
      );

      // Presets are webpack's to interpret, so the option goes to it as given.
      expect(resolvedFrom).toBe("errors-only");
      expect(requested).toMatchObject({ errors: true, warnings: false });
    });

    it("reports both when no stats option is set", () => {
      /** @type {EXPECTED_OBJECT} */
      let requested;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: { createStatsOptions: () => ({}) },
      };

      toBundles(/** @type {EXPECTED_OBJECT} */ (stats), undefined, undefined);

      expect(requested).toMatchObject({ errors: true, warnings: true });
    });

    it("lets the deprecated statsOptions win over the stats option", () => {
      /** @type {EXPECTED_OBJECT} */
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

      toBundles(
        /** @type {EXPECTED_OBJECT} */ (stats),
        { warnings: true },
        "errors-only",
      );

      expect(requested).toMatchObject({ warnings: true });
    });

    it("keeps the fields the client needs, whatever statsOptions asks for", () => {
      /** @type {EXPECTED_OBJECT} */
      let requested;
      const stats = {
        toJson: (options) => {
          requested = options;
          return { hash: "abc" };
        },
        compilation: undefined,
      };

      toBundles(/** @type {EXPECTED_OBJECT} */ (stats), {
        hash: false,
        timings: false,
        children: true,
      });

      expect(requested).toMatchObject({
        hash: true,
        timings: true,
        children: false,
      });
    });
  });

  describe("createEventStream", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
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
      jest.advanceTimersByTime(1000);

      expect(writes.some((w) => w.includes("💓"))).toBe(true);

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

      expect(writes.some((w) => w.includes('"action":"built"'))).toBe(true);
      expect(writes.some((w) => w.includes('"hash":"abc"'))).toBe(true);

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

      expect(ended).toBe(true);
    });

    it("does not catch a client up on a response that already ended", () => {
      const stream = createEventStream(5000, noopLogger);
      const { res, writes } = attachClient(stream);

      res.end();
      writes.length = 0;

      stream.publishTo(res, { action: "sync", hash: "abc" });

      expect(writes).toHaveLength(0);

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

      expect(writes).toHaveLength(0);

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

      expect(
        messages.filter((message) => message.startsWith("Client disconnected")),
      ).toEqual(["Client disconnected (0 active)"]);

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
      expect(messages).toContain("Client disconnected (0 active)");

      stream.close();
    });

    it("sets Connection: keep-alive for HTTP/1 clients", () => {
      const stream = createEventStream(5000, noopLogger);
      const { headers } = attachClient(stream, { httpVersion: "1.1" });
      expect(headers.Connection).toBe("keep-alive");
      stream.close();
    });

    it("does not set Connection: keep-alive for HTTP/2 clients", () => {
      const stream = createEventStream(5000, noopLogger);
      const { headers } = attachClient(stream, { httpVersion: "2.0" });
      expect(headers.Connection).toBeUndefined();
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
       * @param {EXPECTED_ANY} cors the `cors` option, `undefined` for the default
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
        it.each([
          "http://localhost:3000",
          "https://evil.example",
          "http://192.168.1.10:3000",
          "null",
        ])("grants %s, as it did before the option existed", (origin) => {
          expect(grantFor(undefined, origin)).toStrictEqual({
            allow: "*",
            vary: undefined,
          });
        });

        it("still serves a client that sent no origin at all", () => {
          // Which is every same-origin `EventSource`: a browser sends no
          // `Origin` for one, so the default must not be read as a refusal.
          const stream = createEventStream(5000, noopLogger);
          const { headers, writes } = attachClient(stream);

          expect(headers["Content-Type"]).toBe(
            "text/event-stream;charset=utf-8",
          );
          expect(writes).toContain("\n");

          stream.close();
        });
      });

      // What the default becomes in the next major, and what the WebSocket
      // transport already does. Vite's `server.cors` default, for Vite's
      // reason: a page on another port of the same machine is the one
      // cross-origin case that is normal in development.
      describe("the local origins", () => {
        it.each([
          "http://localhost:3000",
          "http://localhost",
          "https://localhost:8080",
          "http://app.localhost:3000",
          "http://127.0.0.1:3000",
          "http://[::1]:3000",
        ])("grant the local origin %s", (origin) => {
          expect(grantFor(CORS_LOCAL_ORIGINS, origin)).toStrictEqual({
            allow: origin,
            vary: "Origin",
          });
        });

        it.each([
          "https://evil.example",
          // The pattern is anchored at both ends, so neither half of a
          // hostname that merely contains a local one counts as one.
          "http://localhost.evil.example",
          "http://127.0.0.1.evil.example",
          "http://192.168.1.10:3000",
          // What a sandboxed frame or a `file:` page sends.
          "null",
        ])("grant nothing to %s", (origin) => {
          expect(grantFor(CORS_LOCAL_ORIGINS, origin)).toStrictEqual({
            allow: undefined,
            vary: "Origin",
          });
        });
      });

      it("grants every origin for true", () => {
        expect(grantFor(true, "https://evil.example")).toStrictEqual({
          allow: "*",
          vary: undefined,
        });
      });

      it("grants nothing at all for false", () => {
        expect(grantFor(false, "http://localhost:3000")).toStrictEqual({
          allow: undefined,
          vary: undefined,
        });
      });

      it("takes one origin as a string", () => {
        expect(
          grantFor("http://localhost:3000", "http://localhost:3000"),
        ).toStrictEqual({ allow: "http://localhost:3000", vary: "Origin" });
        expect(
          grantFor("http://localhost:3000", "https://evil.example").allow,
        ).toBeUndefined();
      });

      it("takes a list, of strings and patterns together", () => {
        const cors = ["http://localhost:3000", /^https:\/\/\w+\.test$/];

        expect(grantFor(cors, "http://localhost:3000").allow).toBe(
          "http://localhost:3000",
        );
        expect(grantFor(cors, "https://app.test").allow).toBe(
          "https://app.test",
        );
        expect(grantFor(cors, "https://evil.example").allow).toBeUndefined();
      });

      it("takes a pattern", () => {
        expect(grantFor(/^http:\/\/app\./, "http://app.test").allow).toBe(
          "http://app.test",
        );
        expect(
          grantFor(/^http:\/\/app\./, "http://evil.test").allow,
        ).toBeUndefined();
      });

      // `test()` on a `g` or `y` pattern leaves `lastIndex` at the end of the
      // match, and the option is resolved once and then reused for every
      // request — so the same origin was granted and refused by turns. One
      // instance, asked twice, is the whole test: a pattern written fresh each
      // time would never show it.
      it.each([
        ["global", /^http:\/\/a$/g],
        ["sticky", /^http:\/\/a$/y],
      ])(
        "matches a %s pattern on every request, not every other one",
        (_name, cors) => {
          expect(grantFor(cors, "http://a").allow).toBe("http://a");
          expect(grantFor(cors, "http://a").allow).toBe("http://a");
          expect(grantFor(cors, "http://a").allow).toBe("http://a");
        },
      );

      it("matches a global pattern inside a list on every request", () => {
        const cors = ["http://b", /^http:\/\/a$/g];

        expect(grantFor(cors, "http://a").allow).toBe("http://a");
        expect(grantFor(cors, "http://a").allow).toBe("http://a");
      });

      it("asks a function about each origin", () => {
        const cors = (origin) => origin.endsWith(".internal");

        expect(grantFor(cors, "http://build.internal").allow).toBe(
          "http://build.internal",
        );
        expect(grantFor(cors, "https://evil.example").allow).toBeUndefined();
      });

      // So a `cors` written for Vite or `expressjs/cors` reads the same here.
      describe("as an { origin } object", () => {
        it("takes the same values", () => {
          expect(grantFor({ origin: ["http://a"] }, "http://a").allow).toBe(
            "http://a",
          );
          expect(grantFor({ origin: /^http:\/\/a/ }, "http://a").allow).toBe(
            "http://a",
          );
        });

        it("reflects every origin for true", () => {
          // Which is how `expressjs/cors` reads it: everyone, but named rather
          // than wildcarded.
          expect(
            grantFor({ origin: true }, "https://evil.example"),
          ).toStrictEqual({ allow: "https://evil.example", vary: "Origin" });
        });

        it("grants nothing for false, or for no origin key at all", () => {
          expect(
            grantFor({ origin: false }, "http://localhost:3000").allow,
          ).toBeUndefined();
          expect(grantFor({}, "http://localhost:3000").allow).toBeUndefined();
        });
      });

      it("grants nothing when there is no origin to echo", () => {
        expect(grantFor(["http://localhost:3000"]).allow).toBeUndefined();
      });

      it("does not read two origins as one", () => {
        // Node joins repeated headers with a comma, so a request carrying
        // `Origin` twice arrives as one string. Matching it has to fail rather
        // than match either half.
        expect(
          grantFor(
            ["http://localhost:3000"],
            "http://localhost:3000, https://evil.example",
          ).allow,
        ).toBeUndefined();
        // And a pattern has to refuse it too, which is what anchoring the
        // local-origins one at both ends is for.
        expect(
          grantFor(
            CORS_LOCAL_ORIGINS,
            "http://localhost:3000, https://evil.example",
          ).allow,
        ).toBeUndefined();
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
        expect(c.writes.some((w) => w.includes('"hash":"xyz"'))).toBe(true);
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
      expect(messages).toContain("Client connected (1 active)");

      closeHandler();
      expect(messages).toContain("Client disconnected (0 active)");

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
    expect(messages).toContain(
      'Hot module replacement enabled, serving events at "/__hmr" over Server-Sent Events',
    );

    hot.close();
  });

  it("exposes publish() so callers can broadcast custom payloads", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    hot.publish({ action: "custom-thing", payload: 42 });

    expect(
      writes.some(
        (w) =>
          w.includes('"action":"custom-thing"') && w.includes('"payload":42'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("includes the changed file in the building payload", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitInvalid("/src/index.js");

    expect(
      writes.some(
        (w) =>
          w.includes('"action":"building"') &&
          w.includes('"file":"/src/index.js"'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("omits the file field when the invalid hook reports none", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitInvalid();

    const building = writes.find((w) => w.includes('"action":"building"'));
    expect(building).toBeDefined();
    expect(building).not.toContain('"file"');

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

    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(body).toBe("already-started");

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
    expect(building).toContain('"name":"main"');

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
    expect(building).toHaveLength(1);
    expect(building[0]).toContain('"name":"widget"');
    expect(building[0]).toContain('"file":"/src/widget.js"');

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

    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(true);
    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(false);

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

    expect(writes.filter((w) => w.includes('"action":"sync"'))).toHaveLength(2);
    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(false);

    hot.close();
  });

  const CONTEXT = path.resolve("/app");

  /**
   * @param {{ copied?: string[], modified?: string[], html?: string[] }} build the files the build copied (from `public/`), the files that started it, and its HTML modules (from `src/`)
   * @returns {EXPECTED_OBJECT} fake compilation
   */
  function makeBuild({ copied = [], modified, html = [] } = {}) {
    return {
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
      modules: [
        {
          type: "javascript/auto",
          resource: path.resolve(CONTEXT, "src/index.js"),
        },
        ...html.map((name) => ({
          type: "html",
          resource: path.resolve(CONTEXT, `src/${name}`),
          readableIdentifier: () => `./src/${name}`,
        })),
      ],
      requestShortener: {},
    };
  }

  /**
   * @param {EXPECTED_OBJECT} overrides stats overrides
   * @param {EXPECTED_OBJECT} compilation fake compilation
   * @returns {EXPECTED_OBJECT} fake stats with the compilation
   */
  function withCompilation(overrides, compilation) {
    return { ...makeFakeStats(overrides), compilation };
  }

  it("publishes built with a copied file whose source changed, though the hash did not", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const copied = ["data.json", "index.html"];

    compiler.emitDone(withCompilation({ hash: "same" }, makeBuild({ copied })));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        { hash: "same" },
        makeBuild({ copied, modified: ["public/index.html", "public"] }),
      ),
    );

    const built = writes.filter((w) => w.includes('"action":"built"'));

    expect(built).toHaveLength(1);
    expect(built[0]).toContain('"changedFiles":["index.html"]');

    hot.close();
  });

  it("does not count a copied file a build makes anew when only a module changed", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const copied = ["index.html"];

    compiler.emitDone(withCompilation({ hash: "one" }, makeBuild({ copied })));
    writes.length = 0;

    // A plugin stamps the copied file on every build, so it is written with
    // new content each time; the page is not stale for that.
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        { hash: "two" },
        makeBuild({ copied, modified: ["src/index.js"] }),
      ),
    );

    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("finds the source of a copied file named from the directory it is copied from", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    // As Rspack names it: from `public/`, which the asset does not say.
    const build = (modified) => ({
      ...makeBuild({ modified }),
      getAssets: () => [
        {
          name: "index.html",
          info: { copied: true, sourceFilename: "index.html" },
        },
      ],
    });

    compiler.emitDone(withCompilation({ hash: "same" }, build()));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation({ hash: "same" }, build(["public/index.html"])),
    );

    expect(
      writes.some((w) => w.includes('"changedFiles":["index.html"]')),
    ).toBe(true);

    hot.close();
  });

  it("does not take a module's own file for the file a copy is made from", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    // Named as Rspack names it, from the directory it is copied from; a
    // module of the same name changes.
    const build = (modified) => ({
      ...makeBuild({ modified }),
      getAssets: () => [
        {
          name: "index.js",
          info: { copied: true, sourceFilename: "index.js" },
        },
      ],
    });

    compiler.emitDone(withCompilation({ hash: "one" }, build()));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation({ hash: "two" }, build(["src/index.js"])),
    );

    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("does not count a copied file new in a build `invalidate()` started", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(
      withCompilation({}, makeBuild({ copied: ["index.html"] })),
    );
    writes.length = 0;

    // Nothing changed on disk; a plugin copied one more file all the same.
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        {},
        makeBuild({ copied: ["index.html", "extra.txt"], modified: [] }),
      ),
    );

    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("counts a copied file that is new since the last build", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(
      withCompilation({}, makeBuild({ copied: ["index.html"] })),
    );
    writes.length = 0;

    // A file added to a copied directory: the watcher names the directory.
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        {},
        makeBuild({
          copied: ["index.html", "about.html"],
          modified: ["public"],
        }),
      ),
    );

    expect(
      writes.some((w) => w.includes('"changedFiles":["about.html"]')),
    ).toBe(true);

    hot.close();
  });

  it("publishes built with an HTML entry point whose file changed", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(
      withCompilation({ hash: "one" }, makeBuild({ html: ["index.html"] })),
    );
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        { hash: "two" },
        makeBuild({ html: ["index.html"], modified: ["src/index.html"] }),
      ),
    );

    expect(
      writes.some((w) => w.includes('"changedFiles":["./src/index.html"]')),
    ).toBe(true);

    writes.length = 0;

    // A script it loads changed: an update, not a reload.
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        { hash: "three" },
        makeBuild({ html: ["index.html"], modified: ["src/index.js"] }),
      ),
    );

    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("says nothing about changed files on the first build", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(
      withCompilation(
        {},
        makeBuild({ copied: ["index.html"], modified: ["public/index.html"] }),
      ),
    );

    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("publishes sync when nothing it copies changed and the hash did not", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const copied = ["index.html"];

    compiler.emitDone(withCompilation({ hash: "same" }, makeBuild({ copied })));
    writes.length = 0;

    // Started by `invalidate()`: nothing changed on disk.
    compiler.emitInvalid();
    compiler.emitDone(withCompilation({ hash: "same" }, makeBuild({ copied })));

    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("catches a client up without the changed files of the last build", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const copied = ["index.html"];

    compiler.emitDone(withCompilation({}, makeBuild({ copied })));
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        {},
        makeBuild({ copied, modified: ["public/index.html"] }),
      ),
    );

    const { writes } = attachClient({ handler: hot.handle });

    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("reports changed files on the bundle of a multi-compiler that copied them", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const build = (modified) => ({
      stats: [
        withCompilation(
          { name: "app", hash: "app-1" },
          makeBuild({ copied: ["index.html"], modified }),
        ),
        withCompilation(
          { name: "admin", hash: "admin-1" },
          makeBuild({ modified }),
        ),
      ],
    });

    compiler.emitDone(build());
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(build(["public/index.html"]));

    expect(
      writes.some(
        (w) =>
          w.includes('"name":"app"') &&
          w.includes('"action":"built"') &&
          w.includes('"changedFiles":["index.html"]'),
      ),
    ).toBe(true);
    expect(
      writes.some(
        (w) => w.includes('"name":"admin"') && w.includes('"action":"sync"'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("does not report again the changed files of a child that did not rebuild", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const admin = (hash) =>
      withCompilation({ name: "admin", hash }, makeBuild());

    compiler.emitDone({
      stats: [
        withCompilation(
          { name: "app", hash: "app-1" },
          makeBuild({ copied: ["index.html"] }),
        ),
        admin("admin-1"),
      ],
    });

    // The app's copy changes and only it rebuilds.
    const app = withCompilation(
      { name: "app", hash: "app-1" },
      makeBuild({ copied: ["index.html"], modified: ["public/index.html"] }),
    );

    compiler.emitInvalid();
    compiler.emitDone({ stats: [app, admin("admin-1")] });

    expect(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"changedFiles"'),
      ),
    ).toBe(true);

    writes.length = 0;

    // Only admin rebuilds: webpack hands back the app's last stats as they
    // were, and what started that build is old news.
    compiler.emitInvalid();
    compiler.emitDone({ stats: [app, admin("admin-2")] });

    expect(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"action":"sync"'),
      ),
    ).toBe(true);
    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    hot.close();
  });

  it("reports the changed files of a failed build with the build that fixes it", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });
    const copied = ["index.html"];
    const failing = (stats) => ({ ...stats, hasErrors: () => true });

    compiler.emitDone(withCompilation({ hash: "one" }, makeBuild({ copied })));

    compiler.emitInvalid();
    compiler.emitDone(
      failing(
        withCompilation(
          { hash: "two", errors: ["broken"] },
          makeBuild({ copied, modified: ["public/index.html"] }),
        ),
      ),
    );

    expect(writes.some((w) => w.includes('"changedFiles"'))).toBe(false);

    writes.length = 0;

    // The fix touches the module alone.
    compiler.emitInvalid();
    compiler.emitDone(
      withCompilation(
        { hash: "three" },
        makeBuild({ copied, modified: ["src/index.js"] }),
      ),
    );

    expect(
      writes.some(
        (w) =>
          w.includes('"action":"built"') &&
          w.includes('"changedFiles":["index.html"]'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("publishes built when the bundle's hash changed", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes } = attachClient({ handler: hot.handle });

    compiler.emitDone(makeFakeStats({ hash: "one" }));
    writes.length = 0;

    compiler.emitInvalid();
    compiler.emitDone(makeFakeStats({ hash: "two" }));

    expect(
      writes.some(
        (w) => w.includes('"action":"built"') && w.includes('"hash":"two"'),
      ),
    ).toBe(true);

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

    expect(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"action":"sync"'),
      ),
    ).toBe(true);
    expect(
      writes.some(
        (w) => w.includes('"name":"admin"') && w.includes('"action":"built"'),
      ),
    ).toBe(true);
    expect(
      writes.some(
        (w) => w.includes('"name":"app"') && w.includes('"action":"built"'),
      ),
    ).toBe(false);

    hot.close();
  });

  it("does not sync new clients while a rebuild is in progress", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    compiler.emitDone(makeFakeStats());
    compiler.emitInvalid();

    const { writes } = attachClient({ handler: hot.handle });

    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(false);

    hot.close();
  });

  it("sends a sync payload to a client that connects after a build", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    // A build finishes BEFORE anyone connects.
    compiler.emitDone(makeFakeStats());

    const { writes } = attachClient({ handler: hot.handle });

    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(true);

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

    expect(statusCode).toBe(404);
    expect(ended).toBe(true);
  });

  it("does not re-send the catch-up sync to already connected clients", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    const { writes: firstWrites } = attachClient({ handler: hot.handle });

    compiler.emitDone(makeFakeStats());
    firstWrites.length = 0;

    const { writes: secondWrites } = attachClient({ handler: hot.handle });

    expect(secondWrites.some((w) => w.includes('"action":"sync"'))).toBe(true);
    expect(firstWrites.some((w) => w.includes('"action":"sync"'))).toBe(false);

    hot.close();
  });

  it("hands a new client's request to onConnect along with the client", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    /** @type {EXPECTED_OBJECT[]} */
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

    expect(joined).toHaveLength(1);
    expect(joined[0].client).toBe(res);
    expect(joined[0].req.headers.origin).toBe("http://example.test");

    hot.close();
  });

  it("lets a stream without the token through when it is not required", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, { token: { required: false } });
    /** @type {EXPECTED_OBJECT[]} */
    const joined = [];

    hot.onConnect((client, req) => {
      joined.push(req);
    });

    attachClient({ handler: hot.handle });

    expect(typeof hot.token).toBe("string");
    expect(joined).toHaveLength(1);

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
    expect(writes.some((w) => w.includes('"action":"sync"'))).toBe(false);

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
    expect(() => attachClient({ handler: hot.handle })).not.toThrow();
  });

  it("calls every subscriber, in the order they were added", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});
    /** @type {string[]} */
    const calls = [];

    hot.onConnect(() => calls.push("first"));
    hot.onConnect(() => calls.push("second"));

    attachClient({ handler: hot.handle });

    expect(calls).toStrictEqual(["first", "second"]);

    hot.close();
  });

  it("has no upgrade to answer over Server-Sent Events", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {});

    // Said rather than thrown, so a caller that owns `upgrade` can pass the
    // request on to whatever else it serves.
    expect(hot.handleUpgrade({}, {}, Buffer.alloc(0))).toBe(false);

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

    expect(writes.some((w) => w.includes('"action":"built"'))).toBe(false);
    expect(
      writes.filter((w) => w.includes('"action":"sync"')).length,
    ).toBeGreaterThanOrEqual(2);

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

    expect(
      writes.some(
        (w) =>
          w.includes('"name":"child-bundle"') && w.includes('"action":"built"'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("warns that statsOptions is deprecated", () => {
    const warnings = [];
    const compiler = makeFakeCompiler({
      log() {},
      warn: (m) => warnings.push(m),
    });
    const hot = createHot(compiler, { statsOptions: { warnings: false } });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'hot.statsOptions' option is deprecated");

    hot.close();
  });

  it("does not warn when statsOptions is not used", () => {
    const warnings = [];
    const compiler = makeFakeCompiler({
      log() {},
      warn: (m) => warnings.push(m),
    });
    const hot = createHot(compiler, {});

    expect(warnings).toHaveLength(0);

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

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'hot.progress' option is deprecated");

    hot.close();
  });

  it("forwards custom statsOptions to stats.toJson", () => {
    const compiler = makeFakeCompiler();
    const hot = createHot(compiler, {
      statsOptions: { modules: true, ids: true },
    });
    attachClient({ handler: hot.handle });

    /** @type {EXPECTED_OBJECT} */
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

    expect(receivedOptions).toMatchObject({ modules: true, ids: true });

    hot.close();
  });

  it("publishes throttled progress events when progress is enabled", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_OBJECT} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {EXPECTED_OBJECT} handler handler */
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

    expect(progressWrites).toHaveLength(2);
    expect(progressWrites.some((w) => w.includes('"percent":10'))).toBe(true);
    expect(
      progressWrites.some(
        (w) => w.includes('"percent":50') && w.includes('"message":"sealing"'),
      ),
    ).toBe(true);

    hot.close();
  });

  it("resets the progress throttle when a new build starts", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_OBJECT} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {EXPECTED_OBJECT} handler handler */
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

    expect(writes.some((w) => w.includes('"action":"progress"'))).toBe(true);

    hot.close();
  });

  it("does not publish progress events after close()", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_OBJECT} */
    let progressHandler;

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {EXPECTED_OBJECT} handler handler */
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

    expect(writes).toHaveLength(0);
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

    expect(writes).toHaveLength(0);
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
   * @param {EXPECTED_OBJECT} compiler fake compiler
   * @param {EXPECTED_OBJECT=} options extra hot options
   * @param {((hot: EXPECTED_OBJECT, server: EXPECTED_OBJECT) => void)=} connect_ wire the endpoint to the server, instead of `attach`
   * @returns {Promise<{ hot: EXPECTED_OBJECT, url: string, stop: () => Promise<void> }>} the running endpoint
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
   * @param {EXPECTED_OBJECT=} headers request headers to connect with
   * @returns {Promise<{ socket: EXPECTED_OBJECT, messages: string[] }>} the open client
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

    expect(messages).toContain(
      'Hot module replacement enabled, serving events at "/__hmr" over a WebSocket',
    );
  });

  it("publishes a build to a connected client", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);
    const { messages } = await connect(endpoint.url);

    compiler.emitDone(makeFakeStats());
    await until(() => messages.length > 0);

    // The same payloads the SSE transport publishes, without its `data:` frame.
    expect(JSON.parse(messages[0]).action).toBe("built");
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

    expect(sync.action).toBe("sync");
    expect(sync.hash).toBe("joined-late");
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
    expect(response.status).toBe(426);
    expect(await response.text()).toBe("Upgrade Required");
  });

  it("stops answering upgrades once closed", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);

    endpoint.hot.close();

    await expect(connect(endpoint.url)).rejects.toThrow(
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );
  });

  it("hands the upgraded request to onConnect along with the client", async () => {
    const compiler = makeFakeCompiler();
    const endpoint = await serveOverWs(compiler);
    /** @type {EXPECTED_OBJECT[]} */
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
    expect(joined[0].headers.host).toBe(new URL(endpoint.url).host);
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

    expect(messages).toStrictEqual([]);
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
    expect(answered).toStrictEqual([true]);
    expect(JSON.parse(messages[0]).hash).toBe("own-upgrade");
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

    await expect(connect(elsewhere)).rejects.toThrow(
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );

    // The same listener, the endpoint's own path: declining is about which
    // request it is, not a refusal to answer at all.
    compiler.emitDone(makeFakeStats({ hash: "still-answers" }));

    const { messages } = await connect(endpoint.url);

    await until(() => messages.length > 0);

    expect(answered).toStrictEqual([false, true]);
    expect(JSON.parse(messages[0]).hash).toBe("still-answers");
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

      expect(endpoint.hot.token).toBe(false);

      const { socket } = await connect(endpoint.url);

      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("is minted per run when it is turned on", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });

      expect(typeof endpoint.hot.token).toBe("string");
      expect(/** @type {string} */ (endpoint.hot.token).length).toBeGreaterThan(
        8,
      );

      const second = await serveOverWs(makeFakeCompiler(), { token: true });

      expect(second.hot.token).not.toBe(endpoint.hot.token);
    });

    it("refuses a handshake that carries none", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await expect(connect(withoutToken)).rejects.toThrow(
        "Unexpected server response: 403",
      );
    });

    it("refuses a handshake that carries the wrong one", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const wrong = endpoint.url.replace(/\?token=.*$/, "?token=not-the-token");

      await expect(connect(wrong)).rejects.toThrow(
        "Unexpected server response: 403",
      );
    });

    it("refuses one that is right apart from its length", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: true });
      const truncated = endpoint.url.slice(0, -1);

      await expect(connect(truncated)).rejects.toThrow(
        "Unexpected server response: 403",
      );
    });

    it("takes a token of your own, for a client you wrote", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: "a-token-of-my-own",
      });

      expect(endpoint.hot.token).toBe("a-token-of-my-own");

      const { socket } = await connect(endpoint.url);

      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("requires none when it is turned off", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: false });

      expect(endpoint.hot.token).toBe(false);

      const { socket } = await connect(endpoint.url);

      expect(socket.readyState).toBe(socket.OPEN);
    });

    // `required: false` is for a server that weighs the token itself, in
    // `onConnect`, against policy of its own: the token is minted and handed
    // over as usual, and the endpoint lets the handshake through either way.
    it("is handed over but not required with `required: false`", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { required: false },
      });

      expect(typeof endpoint.hot.token).toBe("string");
      expect(endpoint.hot.tokenRequired).toBe(false);

      /** @type {EXPECTED_ANY[]} */
      const joined = [];

      endpoint.hot.onConnect((client, req) => {
        joined.push(req);
      });

      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");
      const { socket } = await connect(withoutToken);

      expect(socket.readyState).toBe(socket.OPEN);

      await connect(endpoint.url);
      await until(() => joined.length > 1);

      // What `onConnect` gets to compare: the token the client carried.
      const carried = joined.map((req) =>
        new URL(req.url, "http://localhost").searchParams.get("token"),
      );

      expect(carried).toEqual([null, endpoint.hot.token]);
    });

    it("takes a value of your own that is not required", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { value: "a-token-of-my-own", required: false },
      });

      expect(endpoint.hot.token).toBe("a-token-of-my-own");
      expect(endpoint.hot.tokenRequired).toBe(false);
    });

    it("is required with the object form by default", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { token: {} });

      expect(typeof endpoint.hot.token).toBe("string");
      expect(endpoint.hot.tokenRequired).toBe(true);

      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await expect(connect(withoutToken)).rejects.toThrow(
        "Unexpected server response: 403",
      );
    });

    it("is required of nobody with `value: false`", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: { value: false },
      });

      expect(endpoint.hot.token).toBe(false);
      expect(endpoint.hot.tokenRequired).toBe(false);
    });

    // The token is checked before the origin, so a caller without one learns
    // nothing about which origins the endpoint would have allowed.
    it("is checked before the origin", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        token: true,
        cors: "https://allowed.example",
      });
      const withoutToken = endpoint.url.replace(/\?token=.*$/, "");

      await expect(
        connect(withoutToken, { origin: "https://allowed.example" }),
      ).rejects.toThrow("Unexpected server response: 403");
    });
  });

  describe("the cross-origin grant", () => {
    it("refuses an origin the default does not allow", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler());

      await expect(
        connect(endpoint.url, { origin: "https://evil.example" }),
      ).rejects.toThrow("Unexpected server response: 403");
    });

    it("allows another origin on the same machine", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler());
      const { socket } = await connect(endpoint.url, {
        origin: "http://localhost:3000",
      });

      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("allows a client that sent no origin at all", async () => {
      // Which is every client that is not a browser — a Node client, a
      // proxy's health check, this test. Browsers always send one.
      const endpoint = await serveOverWs(makeFakeCompiler());
      const { socket } = await connect(endpoint.url);

      expect(socket.readyState).toBe(socket.OPEN);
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

      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("refuses every other origin once cors is off", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), { cors: false });

      await expect(
        connect(endpoint.url, { origin: "http://localhost:3000" }),
      ).rejects.toThrow("Unexpected server response: 403");
    });

    it("allows an origin the option names", async () => {
      const endpoint = await serveOverWs(makeFakeCompiler(), {
        cors: ["https://app.test"],
      });
      const { socket } = await connect(endpoint.url, {
        origin: "https://app.test",
      });

      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("answers the refusal rather than dropping the socket", async () => {
      // A socket destroyed without a response reads to the client as the
      // server going away, and a client that reconnects would do it forever.
      const endpoint = await serveOverWs(makeFakeCompiler());

      await expect(
        connect(endpoint.url, { origin: "https://evil.example" }),
      ).rejects.toThrow(/403/);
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

      await expect(
        connect(endpoint.url, { origin: "https://evil.example" }),
      ).rejects.toThrow("Unexpected server response: 403");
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

    await expect(connect(endpoint.url)).rejects.toThrow(
      /timed out connecting|ECONNREFUSED|socket hang up|Unexpected server response/,
    );

    const { messages } = await connect(endpoint.url, {
      origin: "http://allowed.test",
    });

    compiler.emitDone(makeFakeStats());
    await until(() => messages.length > 0);

    expect(JSON.parse(messages[0]).action).toBe("built");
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
     * @param {EXPECTED_OBJECT} compiler fake compiler
     * @param {EXPECTED_OBJECT=} options extra hot options
     * @returns {Promise<{ hot: EXPECTED_OBJECT, url: string, port: number }>} the endpoint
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

      expect(JSON.parse(messages[0]).hash).toBe("own-port");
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

      expect(
        endpoint.hot.handleUpgrade(
          { url: endpoint.hot.path, headers: { upgrade: "websocket" } },
          fakeSocket,
          Buffer.alloc(0),
        ),
      ).toBe(false);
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

      expect(JSON.parse(messages[0]).hash).toBe("own-server");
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

      expect(socket.protocol).toBe("second");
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

      expect(endpoint.url).toContain("/__hmr");
      expect(JSON.parse(messages[0]).hash).toBe("path-kept");
    });

    it("refuses an origin the option does not allow on its own port too", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);

      await expect(
        connect(endpoint.url, { Origin: "https://evil.example" }),
      ).rejects.toThrow(/Unexpected server response: 403/);
    });

    it("requires the token on its own port too", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler, { token: "secret" });

      await expect(connect(endpoint.url)).rejects.toThrow(
        /Unexpected server response: 403/,
      );

      const { socket } = await connect(`${endpoint.url}?token=secret`);

      expect(socket.readyState).toBe(socket.OPEN);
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

      await expect(connect(`${endpoint.url}?deny=1`)).rejects.toThrow(
        /Unexpected server response: 401/,
      );

      const { socket } = await connect(endpoint.url);

      expect(socket.readyState).toBe(socket.OPEN);
      expect(asked).toHaveLength(2);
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

      await expect(connect(endpoint.url)).rejects.toThrow(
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

      await expect(
        connect(endpoint.url, { Origin: "https://evil.example" }),
      ).rejects.toThrow(/Unexpected server response: 403/);
      expect(asked).toBe(false);
    });

    it("stops listening on its own port once closed", async () => {
      const compiler = makeFakeCompiler();
      const endpoint = await serveOnOwnPort(compiler);

      endpoint.hot.close();

      await expect(connect(endpoint.url)).rejects.toThrow(
        /timed out connecting|ECONNREFUSED|socket hang up/,
      );
    });
  });
});

describe("createHot over a transport of your own", () => {
  /**
   * The smallest thing `createHot` will publish through: it keeps the payloads
   * in an array rather than putting them on a wire.
   * @returns {EXPECTED_OBJECT} a recording client stream
   */
  function createRecordingStream() {
    /** @type {EXPECTED_OBJECT[]} */
    const clients = [];
    /** @type {EXPECTED_OBJECT[]} */
    const published = [];
    /** @type {EXPECTED_OBJECT} */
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

    expect(one.sent).toStrictEqual([{ action: "error", message: "for one" }]);
    expect(other.sent).toStrictEqual([
      { action: "error", message: "for the other" },
    ]);
    expect(stream.published).toStrictEqual([]);

    hot.publish({ action: "reload" });

    expect(stream.published).toStrictEqual([{ action: "reload" }]);

    hot.close();
  });

  it("publishes through it instead of the built-in transports", () => {
    const compiler = makeFakeCompiler();
    const stream = createRecordingStream();
    const hot = createHot(compiler, { transport: () => stream });

    stream.connect({ sent: [] });
    compiler.emitDone(makeFakeStats());

    expect(stream.published.map((p) => p.action)).toContain("built");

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

    expect(client.sent).toStrictEqual([
      expect.objectContaining({
        action: "sync",
        errors: ["broken"],
        warnings: ["odd"],
      }),
    ]);

    hot.close();
  });

  it("is handed the resolved path and heartbeat", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_OBJECT} */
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
    expect(received).toEqual({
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

    expect(client.sent).toHaveLength(1);
    expect(client.sent[0].action).toBe("sync");
    expect(client.sent[0].hash).toBe("late");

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
    expect(declarations).not.toMatch(/\bimport\("ws"\)/);
  });

  it("names what a returned object is missing rather than failing later", () => {
    const compiler = makeFakeCompiler();

    // Publishing through a half-built stream would throw from whichever call
    // it lacks, a long way from the option that built it.
    expect(() =>
      createHot(compiler, { transport: () => ({ publish() {} }) }),
    ).toThrow(
      "The 'hot.transport' function must return a client stream, which is missing: close, onConnect, publishTo.",
    );
  });

  it("treats a transport returning nothing the same way", () => {
    const compiler = makeFakeCompiler();

    expect(() => createHot(compiler, { transport: () => undefined })).toThrow(
      /must return a client stream, which is missing: close, onConnect/,
    );
  });

  it("accepts a transport that only does what a transport must", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_ANY[]} */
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

    expect(published).toEqual([{ action: "built" }]);

    hot.close();
  });

  it("rejects an optional method that is not callable", () => {
    const compiler = makeFakeCompiler();

    // Absent is the supported case; present and not callable would pass
    // startup and throw from the endpoint instead, which is the failure this
    // validation exists to prevent.
    expect(() =>
      createHot(compiler, {
        transport: () => ({
          close() {},
          onConnect() {},
          publish() {},
          publishTo() {},
          handler: true,
        }),
      }),
    ).toThrow(
      "The 'hot.transport' function returned a client stream whose optional method is not callable: handler.",
    );
  });

  it("names every optional method that is not callable", () => {
    const compiler = makeFakeCompiler();

    expect(() =>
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
    ).toThrow(/optional methods are not callable: handler, hasClients\./);
  });

  it("calls a transport's handler as its own method", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_ANY} */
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

    hot.handle(
      /** @type {EXPECTED_OBJECT} */ ({ url: "/__webpack_hmr" }),
      /** @type {EXPECTED_OBJECT} */ ({ end() {} }),
      () => {},
    );

    expect(receiver).toBe("mine");

    hot.close();
  });

  it("publishes progress to a transport that does not answer hasClients", () => {
    const compiler = makeFakeCompiler();
    /** @type {EXPECTED_OBJECT} */
    let progressHandler;
    /** @type {EXPECTED_ANY[]} */
    const published = [];

    compiler.webpack = {
      ProgressPlugin: class {
        /** @param {EXPECTED_OBJECT} handler handler */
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
    expect(published).toEqual([
      { action: "progress", percent: 25, message: "building" },
    ]);

    hot.close();
  });
});
