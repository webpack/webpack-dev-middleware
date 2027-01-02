import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import webpack from "webpack";

import schema from "../src/options.json";
import {
  clientQuery,
  filterSource,
  injectHotClient,
  isWebTarget,
} from "../src/utils";

/**
 * Run the step the middleware takes in each build, once `make` is done,
 * against a stand-in compilation that holds the entries the configuration
 * names — an `entry` function called as a build calls it — and report the
 * client entries it added. A build with real modules is in
 * `inject-client-build.test.js`.
 * @param {import("webpack").Compiler} compiler compiler
 * @param {{ rspack?: boolean }=} options `rspack` for a compilation as Rspack's, which has no dependency factories
 * @returns {Promise<{ name: string | undefined, request: string }[]>} the entries added, and to which entry point
 */
async function addedEntries(compiler, { rspack = false } = {}) {
  const tap = compiler.hooks.finishMake.taps.find(
    (/** @type {Record<string, unknown>} */ item) =>
      item.name === "webpack-dev-middleware",
  );

  if (!tap) {
    return [];
  }

  const { entry } = compiler.options;
  /** @type {Record<string, { import?: string[] }>} */
  const entries = typeof entry === "function" ? await entry() : entry;
  /** @type {{ name: string | undefined, request: string }[]} */
  const added = [];
  const compilation = {
    compiler,
    entries: new Map(
      Object.entries(entries).map(([name, data]) => [
        name,
        {
          dependencies: (data.import || []).map((request) => ({ request })),
          includeDependencies: [],
          options: { name },
        },
      ]),
    ),
    globalEntry: { dependencies: [], includeDependencies: [], options: {} },
    // webpack's; Rspack's compilation has none.
    dependencyFactories: rspack ? undefined : new Map(),
    moduleGraph: { getModule: () => undefined },
    /**
     * @param {string} _context context
     * @param {{ request: string }} dependency the entry's dependency
     * @param {{ name?: string }} options the entry's options
     * @param {(error?: Error) => void} callback callback
     */
    addEntry(_context, dependency, options, callback) {
      added.push({ name: options.name, request: dependency.request });
      callback();
    },
  };

  await new Promise((resolve, reject) => {
    tap.fn(compilation, (/** @type {Error | undefined} */ error) =>
      error ? reject(error) : resolve(undefined),
    );
  });

  return added;
}

/**
 * @param {import("webpack").Compiler} compiler compiler
 * @returns {boolean} whether HotModuleReplacementPlugin was applied
 */
function hasHmrPlugin(compiler) {
  return compiler.hooks.compilation.taps.some(
    (tap) => tap.name === "HotModuleReplacementPlugin",
  );
}

/**
 * @param {import("webpack").Configuration=} config extra webpack configuration
 * @returns {import("webpack").Compiler} a compiler that has not been run
 */
function makeCompiler(config = {}) {
  const compiler = webpack({
    entry: "./app.js",
    mode: "development",
    ...config,
  });

  // These drive the middleware's own `finishMake` tap with a stand-in
  // compilation, which webpack's `RuntimeEntryPlugin` takes over where there is
  // one: `inject-client-build.test.js` builds with that for real.
  compiler.webpack = new Proxy(compiler.webpack, {
    get: (target, key) =>
      key === "RuntimeEntryPlugin" ? undefined : target[key],
  });

  return compiler;
}

// Every target webpack resolves a platform from, so a change to the check has
// to say which of these it meant to move. `electron-renderer` and `nwjs` are
// browsers that also have node; `webworker` has no document but does have the
// transport — webpack-dev-server has always given both a client.
describe("which targets get a client", () => {
  const WEB = [
    ["nothing, so webpack's default", undefined],
    ["web", "web"],
    // No document, but the transports and webpack's runtime are all an update
    // needs — `test/e2e/worker.test.js` runs one.
    ["webworker", "webworker"],
    ["electron-renderer", "electron-renderer"],
    ["electron13-renderer", "electron13-renderer"],
    ["electron-preload", "electron-preload"],
    ["nwjs", "nwjs"],
    ["node-webkit", "node-webkit"],
    ["browserslist: last 2 versions", "browserslist: last 2 versions"],
    ['["web", "es5"]', ["web", "es5"]],
    ['["node", "web"], a universal target', ["node", "web"]],
    ['["webworker", "node"], also universal', ["webworker", "node"]],
  ];

  const NOT_WEB = [
    // Deno is a context webpack calls `web`, and the client's transports
    // there are untested — unlike a worker, which is in the list above.
    ["deno", "deno"],
    ["node", "node"],
    ["node14", "node14"],
    ["async-node", "async-node"],
    ["electron-main", "electron-main"],
    ['["electron-main", "node"]', ["electron-main", "node"]],
  ];

  /** @type {Record<string, unknown>[]} */
  let compilers = [];

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
  });

  /**
   * @param {Record<string, unknown>} target webpack target
   * @param {import("webpack").Configuration=} extra extra webpack configuration
   * @returns {boolean} whether the client belongs in it
   */
  function verdict(target, extra = {}) {
    const compiler = makeCompiler(
      target === undefined ? extra : { target, ...extra },
    );

    compilers.push(compiler);

    return isWebTarget(compiler);
  }

  for (const [label, target] of WEB) {
    it(`gives one to ${label}`, () => {
      assert.strictEqual(verdict(target), true);
    });
  }

  for (const [label, target] of NOT_WEB) {
    it(`gives none to ${label}`, () => {
      assert.strictEqual(verdict(target), false);
    });
  }

  it("gives none to a target that names no platform", () => {
    // `target: false` is null everywhere, exactly like a universal target, so
    // it is told apart by the target itself rather than by the platform.
    assert.strictEqual(
      verdict(false, {
        output: { chunkFormat: "array-push", chunkLoading: "jsonp" },
      }),
      false,
    );
  });
});

describe("injectHotClient", () => {
  /** @type {Record<string, unknown>[]} */
  let compilers = [];
  /** @type {string[]} */
  let warnings = [];
  /** @type {Record<string, unknown>} */
  const logger = {
    warn: (message) => warnings.push(message),
    log: () => {},
  };

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
    warnings = [];
  });

  /**
   * @param {import("webpack").Configuration=} config extra webpack configuration
   * @returns {import("webpack").Compiler} tracked compiler
   */
  function compiler(config) {
    const created = makeCompiler(config);

    compilers.push(created);

    return created;
  }

  it("adds the client and the plugin", async () => {
    const instance = compiler();

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
    assert.strictEqual(hasHmrPlugin(instance), true);
  });

  it("leaves a compilation that already has the client alone", async () => {
    const instance = compiler({
      entry: ["webpack-dev-middleware/client", "./app.js"],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
  });

  // webpack's `additionalEntries` hook, stood in for so the test runs on a
  // webpack release that does not have it yet.
  describe("a worker the page starts", () => {
    /**
     * @param {Record<string, unknown>} instance compiler
     * @returns {string[] | undefined} the requests the middleware gives each worker, if it tapped
     */
    function workerEntries(instance) {
      /** @type {((requests: string[]) => string[]) | undefined} */
      let tapped;
      const additionalEntries = {
        tap(
          /** @type {string} */ _name,
          /** @type {Record<string, unknown>} */ fn,
        ) {
          tapped = fn;
        },
      };

      instance.webpack = {
        ...instance.webpack,
        dependencies: {
          ...instance.webpack.dependencies,
          WorkerAndWorkletPlugin: {
            getCompilationHooks: () => ({ additionalEntries }),
          },
        },
      };

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport: "sse" },
        logger,
      );

      const tap = instance.hooks.thisCompilation.taps.find(
        (/** @type {Record<string, unknown>} */ item) =>
          item.name === "webpack-dev-middleware",
      );

      if (!tap) {
        return undefined;
      }

      tap.fn({});

      return tapped && tapped([]);
    }

    it("gets the client the page gets", () => {
      const requests = workerEntries(compiler());

      assert.strictEqual(requests.length, 1);
      assert.ok(requests[0].includes(path.join("client", "index.js")));
      assert.ok(requests[0].includes("transport=sse"));
    });

    it("gets the client when every page entry wires its own", async () => {
      const instance = compiler({
        entry: ["webpack-dev-middleware/client", "./app.js"],
      });
      const requests = workerEntries(instance);

      assert.strictEqual((await addedEntries(instance)).length, 0);
      assert.strictEqual(requests.length, 1);
      assert.ok(requests[0].includes(path.join("client", "index.js")));
    });

    it("is skipped where the compiler exposes no dependencies, as Rspack's", async () => {
      const instance = compiler();

      instance.webpack = { ...instance.webpack, dependencies: undefined };

      assert.doesNotThrow(() =>
        injectHotClient(
          [instance],
          { path: "/__webpack_hmr", transport: "sse" },
          logger,
        ),
      );
      assert.strictEqual((await addedEntries(instance)).length, 1);
    });

    it("gets nothing when the target is not the web", () => {
      assert.strictEqual(
        workerEntries(compiler({ target: "node" })),
        undefined,
      );
    });
  });

  // `Infinity` is "keep trying" in node, and JSON writes it as `null`, which the
  // client drops — leaving a server that asked for endless retries with the
  // default number.
  describe("an option that has no spelling in JSON", () => {
    it("sends endless retries as a number the client keeps", () => {
      const query = clientQuery({ connect: { retries: Infinity } });
      const { retries } = JSON.parse(query.connect);

      assert.strictEqual(retries, Number.MAX_SAFE_INTEGER);
    });

    // A timeout is also the delay handed to `setTimeout`, which wraps above
    // 2^31 - 1 milliseconds and would fire at once — so turning an infinite one
    // into a huge number would have the client reconnect in a loop.
    it("does not turn an infinite timeout into a delay", () => {
      const query = clientQuery({ connect: { timeout: Infinity } });
      const { timeout } = JSON.parse(query.connect);

      assert.strictEqual(timeout, null);
    });

    it("leaves a finite count as it was", () => {
      const query = clientQuery({ connect: { retries: 3, timeout: 1000 } });

      assert.deepStrictEqual(JSON.parse(query.connect), {
        retries: 3,
        timeout: 1000,
      });
    });
  });

  // Applying a build by reloading the page, or not at all, has no use for the
  // HMR runtime, so it is not added to a bundle that will never run it.
  describe("the plugin for the modes that do not use it", () => {
    const cases = [
      ["hmr", true],
      ["hmr-only", true],
      ["reload", false],
      ["nothing", false],
      [undefined, true],
    ];

    for (const [apply, expected] of cases) {
      it(`${apply === undefined ? "no apply" : `apply: ${apply}`} ${expected ? "applies" : "does not apply"} HotModuleReplacementPlugin`, async () => {
        const instance = makeCompiler();

        injectHotClient(
          [instance],
          {
            path: "/__webpack_hmr",
            transport: "sse",
            client: apply ? { apply } : undefined,
          },
          logger,
        );

        assert.strictEqual(hasHmrPlugin(instance), expected);
        // The client is added either way: reloading is something it does.
        assert.strictEqual((await addedEntries(instance)).length, 1);
      });
    }

    it("keeps a plugin the configuration already has, without calling it redundant", () => {
      const instance = makeCompiler({
        plugins: [new webpack.HotModuleReplacementPlugin()],
      });

      injectHotClient(
        [instance],
        {
          path: "/__webpack_hmr",
          transport: "sse",
          client: { apply: "reload" },
        },
        logger,
      );

      assert.strictEqual(hasHmrPlugin(instance), true);
      assert.ok(
        !warnings.join("\n").includes("applies HotModuleReplacementPlugin"),
      );
    });
  });

  // What happens to a project written against the README as it was before
  // anything was injected for it. Nothing here should have to change.
  describe("upgrading a project that wired hot itself", () => {
    /**
     * @returns {Record<string, unknown>} the setup the README used to document
     */
    function documentedSetup() {
      return compiler({
        entry: ["webpack-dev-middleware/client", "./app.js"],
        plugins: [new webpack.HotModuleReplacementPlugin()],
      });
    }

    it("adds neither a second client nor a second plugin", async () => {
      const instance = documentedSetup();
      const pluginsBefore = instance.hooks.compilation.taps.filter(
        (tap) => tap.name === "HotModuleReplacementPlugin",
      ).length;

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport: "sse" },
        logger,
      );

      assert.strictEqual((await addedEntries(instance)).length, 0);
      assert.strictEqual(
        instance.hooks.compilation.taps.filter(
          (tap) => tap.name === "HotModuleReplacementPlugin",
        ).length,
        pluginsBefore,
      );
    });

    it("says the plugin is now redundant", () => {
      injectHotClient(
        [documentedSetup()],
        { path: "/__webpack_hmr", transport: "sse" },
        logger,
      );

      assert.ok(
        warnings.join("\n").includes("applies HotModuleReplacementPlugin"),
      );
    });

    // The hazard this guards: a required token only reaches the browser on
    // the entry added here, so asking for one where no entry is added would
    // refuse every client with an unexplained 403.
    it("says a token was required that no client was given", async () => {
      const instance = documentedSetup();

      injectHotClient(
        [instance],
        {
          path: "/__webpack_hmr",
          transport: "sse",
          token: "a-token-nobody-gets",
        },
        logger,
      );
      await addedEntries(instance);

      assert.ok(
        warnings
          .join("\n")
          .includes("no client entry was added to hand one over"),
      );
      // Not the token itself: a minted one is stale by the time anyone reads
      // the warning, and infrastructure warnings travel into CI output.
      assert.ok(!warnings.join("\n").includes("a-token-nobody-gets"));
      assert.ok(warnings.join("\n").includes("token=<the token>"));
    });

    // Nothing is refused for want of it, so there is nothing to warn about.
    it("says nothing about a token that is not required", async () => {
      const instance = documentedSetup();

      injectHotClient(
        [instance],
        {
          path: "/__webpack_hmr",
          transport: "sse",
          token: "a-token-nobody-gets",
          tokenRequired: false,
        },
        logger,
      );
      await addedEntries(instance);

      assert.ok(!warnings.join("\n").includes("no client entry was added"));
    });

    it("says nothing about a token when the client was injected", async () => {
      const instance = compiler({ entry: "./app.js" });

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport: "sse", token: "handed-over" },
        logger,
      );
      await addedEntries(instance);

      assert.ok(!warnings.join("\n").includes("no client entry was added"));
    });

    it("adds the plugin to a project that only had the client entry", () => {
      // This one was broken before: the client was there, nothing applied the
      // update, and the runtime said so on every build.
      const instance = compiler({
        entry: ["webpack-dev-middleware/client", "./app.js"],
      });

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport: "sse" },
        logger,
      );

      assert.strictEqual(hasHmrPlugin(instance), true);
      assert.deepStrictEqual(warnings, []);
    });
  });

  it("still adds the client next to another of the package's exports", async () => {
    // `client/overlay` is a real export and does not connect to anything, so
    // finding one is not finding the client.
    const instance = compiler({
      entry: ["webpack-dev-middleware/client/overlay", "./app.js"],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
  });

  it("recognises the client carrying a query", async () => {
    const instance = compiler({
      entry: ["webpack-dev-middleware/client?overlay=false", "./app.js"],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
  });

  it("does not mistake the project's own client folder for this one", async () => {
    // `./src/client/index.js` is an ordinary application entry, and a common
    // one. Reading it as this package's client leaves the page with no client
    // at all, which is worse than the duplicate it was guarding against.
    const instance = compiler({ entry: "./src/client/index.js" });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
  });

  it("recognises this package's client asked for by path", async () => {
    const instance = compiler({
      entry: [require.resolve("../client-src/index.js"), "./app.js"],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
  });

  it("gives a client to the entry points that lack one, and only those", async () => {
    // Separate pages: one already has the client, the other would connect to
    // nothing without one of its own.
    const instance = compiler({
      entry: {
        landing: ["webpack-dev-middleware/client", "./landing.js"],
        dashboard: "./dashboard.js",
        admin: "./admin.js",
      },
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    // Two added, for `dashboard` and `admin` — not one global entry, which
    // would have given `landing` a second client.
    assert.strictEqual((await addedEntries(instance)).length, 2);
  });

  it("adds one entry for them all when none has a client", async () => {
    const instance = compiler({
      entry: { landing: "./landing.js", dashboard: "./dashboard.js" },
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
  });

  describe("with a transport of your own", () => {
    const transport = () => ({
      close: () => {},
      onConnect: () => {},
      publish: () => {},
      publishTo: () => {},
    });

    it("adds no client, since the built-in one cannot speak it", async () => {
      const instance = compiler();

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport },
        logger,
      );

      // A client configured for Server-Sent Events would ask for a stream the
      // custom transport may not serve, and never connect.
      assert.strictEqual((await addedEntries(instance)).length, 0);
      assert.ok(warnings.join("\n").includes("no client was added"));
    });

    it("still applies the plugin", () => {
      const instance = compiler();

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport },
        logger,
      );

      // Which transport carries the events has nothing to do with the runtime
      // that applies them.
      assert.strictEqual(hasHmrPlugin(instance), true);
    });

    it("says so once, not once per compilation", async () => {
      const first = compiler();
      const second = compiler();

      injectHotClient(
        [first, second],
        { path: "/__webpack_hmr", transport },
        logger,
      );
      await addedEntries(first);
      await addedEntries(second);

      assert.strictEqual(warnings.length, 1);
    });

    it("says nothing to someone who already wired their own client", () => {
      const instance = compiler({
        entry: [
          "./my-hot-client.js",
          "webpack-dev-middleware/client",
          "./app.js",
        ],
      });

      injectHotClient(
        [instance],
        { path: "/__webpack_hmr", transport },
        logger,
      );

      assert.deepStrictEqual(warnings, []);
    });
  });
});

// An overlay filter travels to the browser as its own source, which the client
// puts after `var callback = `. Not every function stringifies into something
// that can stand there.
describe("serializing an overlay filter", () => {
  /**
   * @param {string} source the serialized filter
   * @returns {boolean} whether the client could rebuild it
   */
  function theClientCanRebuild(source) {
    try {
      // The same shape `decodeOverlayOptions` builds in the browser.
      // eslint-disable-next-line no-new-func
      const rebuilt = new Function(
        "message",
        `var callback = ${source}\n return callback(message)`,
      );

      return typeof rebuilt === "function";
    } catch {
      return false;
    }
  }

  /**
   * @param {Record<string, unknown>} message a problem
   * @returns {boolean} whether to show it
   */
  function classicFilter(message) {
    return message.text.length > 0;
  }

  const arrowFilter = (message) => message.text.length > 0;

  const { errors: shorthandFilter } = {
    errors(message) {
      return message.text.length > 0;
    },
  };

  it("keeps an arrow function as it is", () => {
    assert.strictEqual(
      filterSource("errors", arrowFilter),
      arrowFilter.toString(),
    );
    assert.strictEqual(
      theClientCanRebuild(filterSource("errors", arrowFilter)),
      true,
    );
  });

  it("keeps a function as it is", () => {
    assert.strictEqual(
      filterSource("warnings", classicFilter),
      classicFilter.toString(),
    );
    assert.strictEqual(
      theClientCanRebuild(filterSource("warnings", classicFilter)),
      true,
    );
  });

  it("makes a method shorthand into something assignable", () => {
    // `overlay: { errors(message) { ... } }` stringifies to
    // `errors(message) { ... }`, which is not an expression — the client threw
    // on it before this.
    assert.strictEqual(theClientCanRebuild(shorthandFilter.toString()), false);
    assert.strictEqual(
      theClientCanRebuild(filterSource("errors", shorthandFilter)),
      true,
    );
  });

  it("says which option it could not serialize", () => {
    // Nothing makes this assignable, and a stack in the browser would point at
    // the client rather than at the configuration.
    const unusable = { toString: () => "!!! not a function !!!" };

    assert.throws(
      () => filterSource("runtimeErrors", unusable),
      /'hot.client.overlay.runtimeErrors'/,
    );
  });
});

// What `hot.client` becomes in the entry's query. The shapes differ enough
// that each is worth stating: a plain value, `overlay` as a boolean, and
// `overlay` as an object whose filters travel as source.
describe("the browser options as a query", () => {
  it("passes a plain option through as text", () => {
    assert.deepStrictEqual(clientQuery({ logging: "warn", name: "admin" }), {
      logging: "warn",
      name: "admin",
    });
  });

  it("leaves out what was not set", () => {
    assert.deepStrictEqual(
      clientQuery({ logging: undefined, connect: false }),
      {
        connect: "false",
      },
    );
  });

  it("takes no options at all", () => {
    assert.deepStrictEqual(clientQuery(), {});
  });

  it("keeps a boolean overlay a boolean", () => {
    assert.deepStrictEqual(clientQuery({ overlay: false }), {
      overlay: "false",
    });
  });

  it("sends an overlay object as json, filters as source", () => {
    const query = clientQuery({
      overlay: {
        warnings: false,
        trustedTypesPolicyName: "mine",
        errors: (message) => message.text.length > 0,
      },
    });
    const overlay = JSON.parse(query.overlay);

    // Flags and strings survive as themselves; only a filter is encoded.
    assert.strictEqual(overlay.warnings, false);
    assert.strictEqual(overlay.trustedTypesPolicyName, "mine");
    // Rebuilt the way the client rebuilds it, then asked: the source's exact
    // spelling is the formatter's business, what it does is not.
    // eslint-disable-next-line no-new-func
    const rebuilt = new Function(
      "message",
      `var callback = ${decodeURIComponent(overlay.errors)}\n return callback(message)`,
    );

    assert.strictEqual(rebuilt({ text: "boom" }), true);
    assert.strictEqual(rebuilt({ text: "" }), false);
  });

  // `connect` is the second option that may be an object, and its contents
  // only reach the client if they travel as json: `String(value)` would make
  // it `"[object Object]"`, which the client fails to parse and then reads as
  // the boolean `true`, dropping `retries` and `timeout` without a word.
  it("sends a connect object as json", () => {
    assert.deepStrictEqual(
      clientQuery({ connect: { retries: 3, timeout: 5000 } }),
      { connect: '{"retries":3,"timeout":5000}' },
    );
  });

  // A spec replaces the resolved path in the query outright, so the part it
  // leaves out has to be carried over. The client's own fallback is the same
  // path only until someone sets `hot.path`, and then quietly is not.
  it("carries the resolved path into a spec that names no pathname", () => {
    assert.deepStrictEqual(
      clientQuery({ url: { port: 8080 } }, "/custom-hmr"),
      {
        url: '{"port":8080,"pathname":"/custom-hmr"}',
      },
    );
  });

  // Empty is not a path, so it means the same as not saying one. Left as it
  // was, the client would resolve it from its own default rather than from
  // this server's — the same silent mismatch an absent one would cause.
  it("carries the resolved path into a spec whose pathname is empty", () => {
    assert.deepStrictEqual(
      clientQuery({ url: { port: 8080, pathname: "" } }, "/custom-hmr"),
      { url: '{"port":8080,"pathname":"/custom-hmr"}' },
    );
  });

  it("leaves a pathname the spec named alone", () => {
    assert.deepStrictEqual(
      clientQuery({ url: { port: 8080, pathname: "/mine" } }, "/custom-hmr"),
      { url: '{"port":8080,"pathname":"/mine"}' },
    );
  });

  // The client decides which shape it was handed by what the json parses to,
  // not by the first character — so padding cannot hide the object, and a
  // bare number or boolean is not mistaken for one. Serialization is what
  // this file covers; the browser end is in `test/e2e/transport.test.js`.
  it("serializes a spec as json a parser can find", () => {
    const query = clientQuery({ url: { port: 8080 } }, "/hmr");

    assert.deepStrictEqual(JSON.parse(query.url), {
      port: 8080,
      pathname: "/hmr",
    });
  });

  it("does not reach into a path given as a string", () => {
    assert.deepStrictEqual(clientQuery({ url: "/plain" }, "/custom-hmr"), {
      url: "/plain",
    });
  });

  it("keeps a boolean connect a boolean", () => {
    assert.deepStrictEqual(clientQuery({ connect: false }), {
      connect: "false",
    });
  });

  // The rule is the value's shape rather than the option's name, so an option
  // that grows an object form later travels without a change here.
  it("sends any object-valued option as json", () => {
    const query = clientQuery({ connect: { retries: 1 }, logging: "warn" });

    for (const [key, value] of Object.entries(query)) {
      assert.ok(!value.includes("[object Object]"));
      assert.strictEqual(typeof value, "string");
      assert.ok(key);
    }
  });
});

describe("what injectHotClient leaves alone", () => {
  /** @type {Record<string, unknown>[]} */
  let compilers = [];
  /** @type {Record<string, unknown>} */
  const logger = { warn: () => {}, log: () => {} };

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
  });

  /**
   * @param {import("webpack").Configuration=} config extra webpack configuration
   * @returns {import("webpack").Compiler} tracked compiler
   */
  function compiler(config) {
    const created = makeCompiler(config);

    compilers.push(created);

    return created;
  }

  it("adds nothing at all when inject is none", async () => {
    const instance = compiler();

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse", inject: "none" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
    assert.strictEqual(hasHmrPlugin(instance), false);
  });

  it("gives a compilation a browser does not run the plugin, not the client", async () => {
    // A server bundle hot-reloads itself through `module.hot` too — with
    // `webpack/hot/poll` or `webpack/hot/signal` — and webpack-dev-server has
    // always applied the plugin to every compilation it serves, so a project
    // relying on that has none of its own.
    const instance = compiler({ target: "node" });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
    assert.strictEqual(hasHmrPlugin(instance), true);
  });

  it("gives that compilation no plugin either in a mode that never applies an update", () => {
    const instance = compiler({ target: "node" });

    injectHotClient(
      [instance],
      {
        path: "/__webpack_hmr",
        transport: "sse",
        client: { apply: "reload" },
      },
      logger,
    );

    assert.strictEqual(hasHmrPlugin(instance), false);
  });

  it("adds no client but still the plugin when inject is plugin", async () => {
    // A page that wires a runtime of its own still wants its updates applied,
    // which takes the plugin.
    const instance = compiler();

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse", inject: "plugin" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
    assert.strictEqual(hasHmrPlugin(instance), true);
  });

  it("does not warn about a token it never had a client to hand to, when inject is plugin", () => {
    /** @type {string[]} */
    const warned = [];
    const instance = compiler();

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse", inject: "plugin" },
      { warn: (message) => warned.push(message), log: () => {} },
    );

    assert.deepStrictEqual(warned, []);
  });

  it("adds the plugin with inject plugin whatever the client's mode says", () => {
    // `apply` is the injected client's, and none is injected.
    const instance = compiler();

    injectHotClient(
      [instance],
      {
        path: "/__webpack_hmr",
        transport: "sse",
        inject: "plugin",
        client: { apply: "reload" },
      },
      logger,
    );

    assert.strictEqual(hasHmrPlugin(instance), true);
  });

  it("does not say the plugin is applied for a transport of your own when inject is client", async () => {
    /** @type {string[]} */
    const warned = [];
    const instance = compiler();

    injectHotClient(
      [instance],
      {
        path: "/__webpack_hmr",
        transport: () => ({
          close: () => {},
          onConnect: () => {},
          publish: () => {},
          publishTo: () => {},
        }),
        inject: "client",
      },
      { warn: (message) => warned.push(message), log: () => {} },
    );

    assert.strictEqual(hasHmrPlugin(instance), false);
    await addedEntries(instance);

    assert.ok(warned.join("\n").includes("no client was added"));
    assert.ok(!warned.join("\n").includes("still applied"));
  });

  it("adds the client but not the plugin when inject is client", async () => {
    const instance = compiler();

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse", inject: "client" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
    assert.strictEqual(hasHmrPlugin(instance), false);
  });

  it("does not ask for a plugin of your own to be dropped when inject is client", () => {
    /** @type {string[]} */
    const warned = [];
    const instance = compiler({
      plugins: [new webpack.HotModuleReplacementPlugin()],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse", inject: "client" },
      { warn: (message) => warned.push(message), log: () => {} },
    );

    assert.deepStrictEqual(warned, []);
  });

  it("reads the entries an entry function returns", async () => {
    // Decided per build, once the function has run, rather than guessed from
    // the configuration, which only holds the function.
    const instance = compiler({ entry: () => "./app.js" });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 1);
  });

  it("adds an entry every entry point gets to a build with none", async () => {
    // As 8.6 did: `entry: {}` is a build that has no client either.
    const instance = compiler({ entry: {} });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    const added = await addedEntries(instance);

    assert.strictEqual(added.length, 1);
    assert.strictEqual(added[0].name, undefined);
  });

  it("adds nothing to a build with no entry point in Rspack", async () => {
    // Rspack panics on an entry added to a build that has none.
    const instance = compiler({ entry: {} });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual(
      (await addedEntries(instance, { rspack: true })).length,
      0,
    );
  });

  it("sees the client an entry function returns", async () => {
    // A second copy before: the configuration has only the function to read.
    const instance = compiler({
      entry: () => ["webpack-dev-middleware/client", "./app.js"],
    });

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport: "sse" },
      logger,
    );

    assert.strictEqual((await addedEntries(instance)).length, 0);
  });
});

// Every browser option has two spellings — `hot.client` in node, and the
// injected entry's query — and they end in the same place. `transport`, `path`
// and `name` are the ones the middleware knows a value for, so what matters
// there is which of the two wins.
describe("the entry query the client is given", () => {
  /** @type {Record<string, unknown>[]} */
  let compilers = [];
  /** @type {string[]} */
  let warnings = [];
  /** @type {Record<string, unknown>} */
  const logger = {
    warn: (message) => warnings.push(message),
    log: () => {},
  };

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
    warnings = [];
  });

  /**
   * Inject, run the step each build takes, and report the query each added
   * entry carries.
   * @param {Record<string, unknown>} options resolved hot options
   * @param {import("webpack").Configuration=} config extra webpack configuration
   * @returns {Promise<Record<string, string>[]>} one parsed query per entry added
   */
  async function queries(options, config) {
    const instance = makeCompiler(config);

    compilers.push(instance);

    injectHotClient([instance], options, logger);

    return (await addedEntries(instance)).map(({ request }) =>
      Object.fromEntries(new URLSearchParams(request.split("?", 2)[1])),
    );
  }

  it("carries the endpoint and the transport the middleware resolved", async () => {
    assert.deepStrictEqual(await queries({ path: "/__hmr", transport: "ws" }), [
      { url: "/__hmr", transport: "ws" },
    ]);
  });

  it("names the compilation, so a client ignores its siblings", async () => {
    assert.deepStrictEqual(
      await queries(
        { path: "/__webpack_hmr", transport: "sse" },
        { name: "admin" },
      ),
      [{ url: "/__webpack_hmr", transport: "sse", name: "admin" }],
    );
  });

  it("carries every browser option set in node", async () => {
    const [query] = await queries({
      path: "/__webpack_hmr",
      transport: "sse",
      client: {
        apply: "reload",
        connect: false,
        pageParamPrefix: "my-server",
        logging: "warn",
        dynamicPublicPath: true,
        progress: "linear",
        overlay: false,
      },
    });

    assert.deepStrictEqual(query, {
      url: "/__webpack_hmr",
      transport: "sse",
      apply: "reload",
      connect: "false",
      pageParamPrefix: "my-server",
      logging: "warn",
      dynamicPublicPath: "true",
      progress: "linear",
      overlay: "false",
    });
  });

  it("lets the three the middleware knows be overridden", async () => {
    // A page behind a proxy reaches the endpoint on another origin, and its
    // client is no longer one this middleware can address. Written in node, so
    // it is the same option object as everything else.
    const [query] = await queries(
      { path: "/__webpack_hmr", transport: "sse" },
      { name: "admin" },
    );

    assert.strictEqual(query.url, "/__webpack_hmr");
    assert.strictEqual(query.name, "admin");

    const [overridden] = await queries(
      {
        path: "/__webpack_hmr",
        transport: "sse",
        client: {
          url: "wss://dev.example.com/__hmr",
          transport: "ws",
          name: "",
        },
      },
      { name: "admin" },
    );

    assert.deepStrictEqual(overridden, {
      url: "wss://dev.example.com/__hmr",
      transport: "ws",
      name: "",
    });
  });

  it("adds a client for a transport of your own that speaks a built-in one", async () => {
    // The stream is yours; what goes over it is Server-Sent Events, so the
    // built-in client can speak to it once it is told so.
    const transport = () => ({
      close: () => {},
      onConnect: () => {},
      publish: () => {},
      publishTo: () => {},
    });

    assert.deepStrictEqual(
      await queries({
        path: "/__webpack_hmr",
        transport,
        client: { transport: "sse" },
      }),
      [{ url: "/__webpack_hmr", transport: "sse" }],
    );
    assert.deepStrictEqual(warnings, []);
  });

  it("still adds none for one that speaks neither", async () => {
    const transport = () => ({
      close: () => {},
      onConnect: () => {},
      publish: () => {},
      publishTo: () => {},
    });

    assert.deepStrictEqual(
      await queries({ path: "/__webpack_hmr", transport }),
      [],
    );
    assert.ok(warnings.join("\n").includes("hot.client.transport"));
  });
});

// `hot.client.transport` naming a module rather than a wire: a client class of
// someone else's, which the runtime uses in place of the built-in one through
// `__webpack_dev_server_client__`. webpack-dev-server's
// `client.webSocketTransport` has always worked this way.
describe("a client transport of someone else's", () => {
  const CUSTOM = path.resolve(__dirname, "fixtures/custom-client-transport.js");

  /** @type {Record<string, unknown>[]} */
  let compilers = [];
  /** @type {string[]} */
  let warnings = [];
  /** @type {Record<string, unknown>} */
  const logger = {
    warn: (message) => warnings.push(message),
    log: () => {},
  };

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
    warnings = [];
  });

  /**
   * Inject with a `ProvidePlugin` that records instead of applying, run the
   * step each build takes, and report what was added.
   * @param {Record<string, unknown>} options resolved hot options
   * @param {import("webpack").Configuration=} config extra webpack configuration
   * @returns {Promise<{ queries: Record<string, string>[], provided: Record<string, string>[] }>} what was added
   */
  async function inject(options, config) {
    const instance = makeCompiler(config);

    compilers.push(instance);

    /** @type {Record<string, string>[]} */
    const provided = [];
    const real = instance.webpack;

    class RecordingProvidePlugin {
      /**
       * @param {Record<string, string>} definitions what is provided
       */
      constructor(definitions) {
        provided.push(definitions);
      }

      apply() {}
    }

    instance.webpack = { ...real, ProvidePlugin: RecordingProvidePlugin };

    try {
      injectHotClient([instance], options, logger);
    } finally {
      instance.webpack = real;
    }

    return {
      queries: (await addedEntries(instance)).map(({ request }) =>
        Object.fromEntries(new URLSearchParams(request.split("?", 2)[1])),
      ),
      provided,
    };
  }

  it("hands the runtime the module, resolved", async () => {
    const { provided } = await inject({
      path: "/__webpack_hmr",
      transport: "ws",
      client: { transport: CUSTOM },
    });

    assert.deepStrictEqual(provided, [
      { __webpack_dev_server_client__: CUSTOM },
    ]);
  });

  it("resolves a relative request from the compilation's context", async () => {
    const { provided } = await inject(
      {
        path: "/__webpack_hmr",
        transport: "ws",
        client: { transport: "./custom-client-transport.js" },
      },
      { context: path.resolve(__dirname, "fixtures") },
    );

    assert.deepStrictEqual(provided, [
      { __webpack_dev_server_client__: CUSTOM },
    ]);
  });

  it("puts the endpoint's wire on the query, not the module", async () => {
    // The runtime still works out the url's scheme and how to hold the
    // connection open from the wire, and a path there would be neither.
    const { queries } = await inject({
      path: "/__webpack_hmr",
      transport: "sse",
      client: { transport: CUSTOM },
    });

    assert.deepStrictEqual(queries, [
      { url: "/__webpack_hmr", transport: "sse" },
    ]);
  });

  it("does not call it a disagreement with the endpoint", async () => {
    await inject({
      path: "/__webpack_hmr",
      transport: "ws",
      client: { transport: CUSTOM },
    });

    assert.deepStrictEqual(warnings, []);
  });

  it("adds a client to a transport of your own on the server as well", async () => {
    // Both ends are someone else's, so the runtime is told a WebSocket — the
    // wire webpack-dev-server has always built a custom client's url for.
    const { queries, provided } = await inject({
      path: "/ws",
      transport: () => ({
        close: () => {},
        onConnect: () => {},
        publish: () => {},
        publishTo: () => {},
      }),
      client: { transport: CUSTOM },
    });

    assert.deepStrictEqual(queries, [{ url: "/ws", transport: "ws" }]);
    assert.strictEqual(provided.length, 1);
    assert.deepStrictEqual(warnings, []);
  });

  it("provides nothing for a built-in transport", async () => {
    const { provided } = await inject({
      path: "/__webpack_hmr",
      transport: "ws",
      client: { transport: "ws" },
    });

    assert.deepStrictEqual(provided, []);
  });

  it("provides nothing to a compilation a browser does not run", async () => {
    const { provided } = await inject(
      {
        path: "/__webpack_hmr",
        transport: "ws",
        client: { transport: CUSTOM },
      },
      { target: "node" },
    );

    assert.deepStrictEqual(provided, []);
  });

  it("says which module it could not find", async () => {
    await assert.rejects(
      inject({
        path: "/__webpack_hmr",
        transport: "ws",
        client: { transport: "./no-such-client.js" },
      }),
      /'hot\.client\.transport'.*'\.\/no-such-client\.js' could not be resolved/,
    );
  });

  it("is accepted by the schema", () => {
    const client = schema.definitions.HotClient;

    assert.deepStrictEqual(client.properties.transport.anyOf, [
      { enum: ["sse", "ws"] },
      { type: "string", minLength: 1 },
    ]);
  });
});

// Overriding the transport points the client at a different server. Left
// pointing at this one it would ask for a protocol the endpoint does not
// serve, and a page that never connects says nothing about why.
describe("a client transport that disagrees with the endpoint", () => {
  /** @type {Record<string, unknown>[]} */
  let compilers = [];
  /** @type {string[]} */
  let warnings = [];
  /** @type {Record<string, unknown>} */
  const logger = {
    warn: (message) => warnings.push(message),
    log: () => {},
  };

  afterEach(() => {
    for (const compiler of compilers) {
      compiler.close(() => {});
    }

    compilers = [];
    warnings = [];
  });

  /**
   * @param {Record<string, unknown>} client the `hot.client` option
   * @param {string=} transport the endpoint's transport
   * @returns {string[]} what was warned about
   */
  function inject(client, transport = "sse") {
    const instance = makeCompiler();

    compilers.push(instance);

    injectHotClient(
      [instance],
      { path: "/__webpack_hmr", transport, client },
      logger,
    );

    return warnings;
  }

  it("says so when there is no other endpoint to reach", () => {
    assert.ok(
      inject({ transport: "ws" }).join("\n").includes("will not connect"),
    );
  });

  it("says nothing when the client has an endpoint of its own", () => {
    assert.deepStrictEqual(
      inject({ transport: "ws", url: "wss://dev.example.com/__hmr" }),
      [],
    );
  });

  it("says nothing when the two agree", () => {
    assert.deepStrictEqual(inject({ transport: "sse" }), []);
  });

  it("says nothing when the client leaves the transport alone", () => {
    assert.deepStrictEqual(inject({ overlay: false }), []);
  });
});

// The two ways of setting a browser option have to stay one set of names. A
// name the client acts on that the schema refuses is an option with no node
// spelling; one the schema takes that the client ignores silently does
// nothing; two names for one setting is an alias. Both sides are read from
// their own source, or this would just be a third place to forget.
describe("node and the query take the same names", () => {
  const clientSource = fs.readFileSync(
    path.join(__dirname, "..", "client-src", "index.js"),
    "utf8",
  );

  // The deprecated spellings are read by name from a list rather than written
  // out one by one, so they have to be collected from the list.
  const [, legacyList] = /** @type {RegExpMatchArray} */ (
    clientSource.match(/const LEGACY_OPTIONS = \[([\s\S]*?)\];/)
  );
  const legacy = [...legacyList.matchAll(/"([A-Za-z]+)"/g)].map(
    (found) => found[1],
  );

  /** @type {string[]} every name the client acts on from its query */
  const readByClient = [
    ...new Set([
      ...[
        .../** @type {RegExpMatchArray} */ (
          clientSource.match(/function setOverrides\([\s\S]*?\n\}/)
        )[0].matchAll(/overrides(?:\.([A-Za-z]+)|\["([^"]+)"\])/g),
      ].map((found) => found[1] || found[2]),
      ...legacy,
    ]),
  ];

  /** @type {string[]} every name `hot.client` accepts */
  const takenInNode = Object.keys(schema.definitions.HotClient.properties);

  it("reads something from the query at all", () => {
    // The extraction above is regex over source; if it ever stops matching it
    // would compare two empty lists and pass while saying nothing.
    assert.ok(readByClient.length > 10);
    // If the list extraction ever stops matching, the deprecated names would
    // silently drop out of the comparison.
    assert.strictEqual(legacy.length, 6);
  });

  // The names only the query has: `path`, which is what it called `url` first;
  // `token`, which the middleware fills in from `hot.token`; and the released
  // spellings `apply` and `connect` replaced, which an entry written by hand
  // may still carry.
  const queryOnly = ["path", "token", ...legacy];

  it("is one set of names, with nothing on one side only", () => {
    assert.deepStrictEqual(
      readByClient.filter((name) => !queryOnly.includes(name)).toSorted(),
      takenInNode.toSorted(),
    );
    assert.deepStrictEqual(
      takenInNode.filter((name) => queryOnly.includes(name)),
      [],
    );
  });

  // The third place, and the one that is easiest to forget: the typedef the
  // published declarations are generated from. A name the schema takes that
  // it omits is accepted at runtime and rejected by TypeScript, which is how
  // `token` first shipped.
  it("is in the typedef the declarations come from, as well", () => {
    const hotSource = fs.readFileSync(
      path.join(__dirname, "..", "src", "hot.js"),
      "utf8",
    );
    const [typedef] = /** @type {RegExpMatchArray} */ (
      hotSource.match(/@typedef \{object\} HotClientOptions[\s\S]*?\n \*\//)
    );
    const declared = [
      // One level of nesting, since a type can be an object literal —
      // `{ retries?: number }` — and `[^}]+` would stop inside it.
      ...typedef.matchAll(/@property \{(?:[^{}]|\{[^{}]*\})+\} ([A-Za-z]+)/g),
    ].map((found) => found[1]);

    assert.deepStrictEqual(declared.toSorted(), takenInNode.toSorted());
  });
});
