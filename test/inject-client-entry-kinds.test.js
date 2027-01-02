import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { Volume, createFsFromVolume } from "memfs";
import webpack from "webpack";

import { injectHotClient } from "../src/utils";

import RuntimeEntryPluginStandIn from "./helpers/runtime-entry-plugin";
import webpackSince from "./helpers/webpack-since";

const CLIENT = path.resolve(__dirname, "../client/index.js");

const HOT = { path: "/__webpack_hmr", transport: "sse" };

// webpack with `RuntimeEntryPlugin` places the client itself, and gives a page
// with no script of its own a script running it.
const hasRuntimeEntryPlugin = Boolean(webpack.RuntimeEntryPlugin);

/** @type {Record<string, unknown>} */
const logger = { warn: () => {}, log: () => {} };

const FILES = {
  "a.js": 'console.log("a");',
  "b.js": 'console.log("b");',
  "shared.js": "export const shared = 1;",
  "uses-shared.js":
    'import { shared } from "./shared.js";\nconsole.log(shared);',
  "imports-style.js": 'import "./style.css";\nconsole.log("styled");',
  "style.css": "body { color: red; }",
  "other.css": "p { color: blue; }",
  "uses-image.css": 'body { background: url("./image.svg"); }',
  "themed.module.css": ".title { color: green; }",
  "image.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  "text.txt": "text",
  "data.json": '{ "a": 1 }',
  "page.html":
    '<!doctype html><html><head><title>page</title></head><body><script src="./a.js"></script></body></html>',
  "page-b.html":
    '<!doctype html><html><head><title>page b</title></head><body><script src="./a.js"></script></body></html>',
  "page-c.html":
    '<!doctype html><html><head><title>page c</title></head><body><script src="./b.js"></script></body></html>',
  "markup.html":
    "<!doctype html><html><head><title>markup</title></head><body><p>markup</p></body></html>",
  "inline.html":
    '<!doctype html><html><head><title>inline</title></head><body><script>console.log("inline");</script></body></html>',
  "styled.html":
    '<!doctype html><html><head><title>styled</title><link rel="stylesheet" href="./style.css"></head><body><script src="./a.js"></script></body></html>',
  "style-only.html":
    '<!doctype html><html><head><title>style only</title><link rel="stylesheet" href="./style.css"></head><body></body></html>',
  "module.html":
    '<!doctype html><html><head><title>module</title></head><body><script type="module" src="./a.js"></script></body></html>',
  "img.html":
    '<!doctype html><html><head><title>img</title></head><body><img src="./image.svg"><script src="./a.js"></script></body></html>',
  "two-scripts.html":
    '<!doctype html><html><head><title>two</title></head><body><script src="./a.js"></script><script src="./b.js"></script></body></html>',
  "imports-style.html":
    '<!doctype html><html><head><title>imports style</title></head><body><script src="./imports-style.js"></script></body></html>',
};

const ASSET_RULES = [
  { test: /\.svg$/, type: "asset/resource" },
  { test: /\.txt$/, type: "asset/source" },
];

// What a dev server is handed: an entry point that is a page, a stylesheet, an
// asset or a script, alone or depending on one another. Each runs twice, with
// the client and with `HotModuleReplacementPlugin` alone, so whatever the
// client changes beyond itself shows up as a difference.
/** @type {[string, Record<string, unknown>, { runtimeOnlyWithClient?: boolean, scriptOnlyWithClient?: boolean, withoutRuntime?: string[] }?][]} */
const SCENARIOS = [
  ["a script", { entry: "./a.js" }],
  ["scripts", { entry: { a: "./a.js", b: "./b.js" } }],
  ["a script importing a stylesheet", { entry: "./imports-style.js" }],
  [
    "a script and a stylesheet in one entry",
    { entry: ["./a.js", "./style.css"] },
  ],
  ["a stylesheet", { entry: "./style.css" }],
  ["stylesheets", { entry: { s1: "./style.css", s2: "./other.css" } }],
  [
    "a script and a stylesheet",
    { entry: { app: "./a.js", style: "./style.css" } },
  ],
  ["an asset", { entry: "./image.svg" }],
  [
    "an asset a stylesheet uses",
    { entry: { image: "./image.svg", style: "./uses-image.css" } },
  ],
  ["an inline asset", { entry: { app: "./a.js", text: "./text.txt" } }],
  ["JSON", { entry: "./data.json" }],
  ["a page loading a script", { entry: "./page.html" }],
  [
    "a page of markup only",
    { entry: "./markup.html" },
    // The script it is given runs the client, and only that.
    hasRuntimeEntryPlugin ? { scriptOnlyWithClient: true } : {},
  ],
  ["a page with an inline script", { entry: "./inline.html" }],
  ["a page linking a stylesheet", { entry: "./styled.html" }],
  [
    "a page linking only a stylesheet",
    { entry: "./style-only.html" },
    // The script it is given runs the client, and only that.
    hasRuntimeEntryPlugin ? { scriptOnlyWithClient: true } : {},
  ],
  ["a page loading a module script", { entry: "./module.html" }],
  ["a page with an image", { entry: "./img.html" }],
  ["a page loading two scripts", { entry: "./two-scripts.html" }],
  [
    "a page whose script imports a stylesheet",
    { entry: "./imports-style.html" },
  ],
  [
    "pages sharing a script",
    { entry: { p1: "./page.html", p2: "./page-b.html" } },
  ],
  ["pages and a script", { entry: { page: "./page.html", app: "./b.js" } }],
  ["a script with `output.html`", { entry: "./a.js", output: { html: true } }],
  [
    "a script and a stylesheet with `output.html`",
    { entry: { main: ["./a.js", "./style.css"] }, output: { html: true } },
  ],
  [
    "a script depending on a script",
    {
      entry: {
        shared: "./shared.js",
        app: { import: "./uses-shared.js", dependOn: "shared" },
      },
    },
  ],
  [
    "scripts depending on one script",
    {
      entry: {
        shared: "./shared.js",
        a: { import: "./a.js", dependOn: "shared" },
        b: { import: "./b.js", dependOn: "shared" },
      },
    },
  ],
  [
    "a chain of scripts depending on each other",
    {
      entry: {
        shared: "./shared.js",
        middle: { import: "./uses-shared.js", dependOn: "shared" },
        app: { import: "./a.js", dependOn: "middle" },
      },
    },
  ],
  [
    "a script depending on a stylesheet",
    {
      entry: {
        style: "./style.css",
        app: { import: "./a.js", dependOn: "style" },
      },
    },
    // webpack puts the runtime in the stylesheet's chunk and emits no script
    // for it, so without the client `app.js` runs with no runtime at all.
    { runtimeOnlyWithClient: true },
  ],
  [
    "a stylesheet depending on a script",
    {
      entry: {
        shared: "./shared.js",
        style: { import: "./style.css", dependOn: "shared" },
      },
    },
  ],
  [
    "a page depending on a script",
    {
      entry: {
        shared: "./shared.js",
        page: { import: "./page.html", dependOn: "shared" },
      },
    },
  ],
  [
    // Its module names its own source types, yet builds JavaScript.
    "an entry point resolving to a shared module",
    {
      entry: { app: "shared-lib" },
      plugins: [
        new webpack.sharing.ConsumeSharedPlugin({
          consumes: {
            "shared-lib": {
              import: "./a.js",
              eager: true,
              requiredVersion: false,
            },
          },
        }),
      ],
    },
  ],
  [
    "an entry point resolving to a remote module",
    {
      entry: { app: "remote/thing" },
      plugins: [
        new webpack.container.ContainerReferencePlugin({
          remoteType: "var",
          remotes: { remote: "remoteContainer" },
        }),
      ],
    },
  ],
  [
    // `EntryPlugin` with no name adds its script to every entry point.
    "a stylesheet beside a script every entry point holds",
    {
      entry: { style: "./style.css" },
      plugins: [
        {
          apply(/** @type {import("webpack").Compiler} */ compiler) {
            new webpack.EntryPlugin(compiler.context, "./a.js", {
              name: undefined,
            }).apply(compiler);
          },
        },
      ],
    },
  ],
  [
    "a script depending on a page",
    {
      entry: {
        page: "./page.html",
        app: { import: "./b.js", dependOn: "page" },
      },
    },
    // Before 5.114.2 webpack put the runtime in the page's chunk, which emits
    // no script, so `app.js` ran without one, with the client or without it.
    webpackSince("5.114.2") ? {} : { withoutRuntime: ["app"] },
  ],
  [
    "a page depending on a page",
    {
      entry: {
        p1: "./page.html",
        p2: { import: "./page-c.html", dependOn: "p1" },
      },
    },
  ],
  [
    "a page and its library",
    {
      entry: {
        page: "./page.html",
        lib: { import: "./page.html", library: { type: "commonjs2" } },
      },
    },
  ],
  [
    "a page with a single runtime chunk",
    {
      entry: { page: "./page.html", app: "./b.js" },
      optimization: { runtimeChunk: "single" },
    },
  ],
  [
    "dependent scripts with a single runtime chunk",
    {
      entry: {
        shared: "./shared.js",
        app: { import: "./uses-shared.js", dependOn: "shared" },
      },
      optimization: { runtimeChunk: "single" },
    },
  ],
  [
    "pages with split chunks",
    {
      entry: { p1: "./page.html", p2: "./page-b.html" },
      optimization: { splitChunks: { chunks: "all", minSize: 0 } },
    },
  ],
  [
    "scripts with split chunks",
    {
      entry: { a: "./uses-shared.js", b: "./uses-shared.js" },
      optimization: { splitChunks: { chunks: "all", minSize: 0 } },
    },
  ],
];

/**
 * @param {import("webpack").Compilation} compilation compilation
 * @param {import("webpack").Chunk} chunk chunk
 * @returns {boolean} true when the chunk holds the client
 */
function hasClient(compilation, chunk) {
  for (const module of compilation.chunkGraph.getChunkModulesIterable(chunk)) {
    if (module.resource && module.resource.split("?", 1)[0] === CLIENT) {
      return true;
    }
  }

  return false;
}

/**
 * @param {import("webpack").Compilation} compilation compilation
 * @param {import("webpack").Chunk} chunk chunk
 * @returns {boolean} true when the chunk's runtime can apply a hot update
 */
function hasHotRuntime(compilation, chunk) {
  for (const module of compilation.chunkGraph.getChunkRuntimeModulesIterable(
    chunk,
  )) {
    if (module.name === "hot module replacement") {
      return true;
    }
  }

  return false;
}

/**
 * @param {import("webpack").Chunk} chunk chunk
 * @returns {boolean} true when the chunk emits a script
 */
function emitsScript(chunk) {
  // A rebuild's hot update is not a script a page loads.
  return [...chunk.files].some(
    (file) => /\.m?js$/.test(file) && !/\.hot-update\.m?js$/.test(file),
  );
}

/**
 * The chunks a page runs: every chunk an entry point depends on loads first,
 * so its own and those of the entry points it depends on.
 * @param {Record<string, unknown>} entrypoint entry point
 * @returns {Set<Record<string, unknown>>} its chunks and its parents'
 */
function loadedChunks(entrypoint) {
  /** @type {Set<Record<string, unknown>>} */
  const chunks = new Set();
  /** @type {Set<Record<string, unknown>>} */
  const seen = new Set();
  const queue = [entrypoint];

  while (queue.length > 0) {
    const group = queue.pop();

    if (seen.has(group)) {
      continue;
    }

    seen.add(group);

    for (const chunk of group.chunks) {
      chunks.add(chunk);
    }

    queue.push(...group.getParents());
  }

  return chunks;
}

/**
 * What a browser would get from a build: for each emitted page, the scripts it
 * loads; for each entry point that emits a script, the chunks that run with it.
 * @param {import("webpack").Compilation} compilation compilation
 * @param {Record<string, unknown>} outputFileSystem where the build was written
 * @param {string} outputPath output directory
 * @returns {{ pages: Record<string, { scripts: number, clients: number, hot: boolean }>, entrypoints: Record<string, { scripts: boolean, clients: number, ownClients: number, hot: boolean, runtime: boolean }> }} the clients each one runs
 */
function inspect(compilation, outputFileSystem, outputPath) {
  /** @type {Map<string, Record<string, unknown>>} */
  const chunkByFile = new Map();

  for (const chunk of compilation.chunks) {
    for (const file of chunk.files) {
      chunkByFile.set(file, chunk);
    }
  }

  /** @type {Record<string, { scripts: number, clients: number, hot: boolean }>} */
  const pages = {};

  for (const file of Object.keys(compilation.assets)) {
    if (!file.endsWith(".html")) {
      continue;
    }

    const html = outputFileSystem
      .readFileSync(path.join(outputPath, file))
      .toString();
    const chunks = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)]
      .map((match) => chunkByFile.get(match[1]))
      .filter(Boolean);

    pages[file] = {
      scripts: chunks.length,
      clients: chunks.filter((chunk) => hasClient(compilation, chunk)).length,
      hot: chunks.some((chunk) => hasHotRuntime(compilation, chunk)),
    };
  }

  /** @type {Record<string, { scripts: boolean, clients: number, ownClients: number, hot: boolean, runtime: boolean }>} */
  const entrypoints = {};

  for (const [name, entrypoint] of compilation.entrypoints) {
    // A page is judged by the scripts its markup loads, above; a script its
    // chunk emits holds the runtime of entry points depending on it.
    const isPage = compilation.entries
      .get(name)
      .dependencies.some(
        (/** @type {import("webpack").Dependency} */ dependency) => {
          const module = compilation.moduleGraph.getModule(dependency);

          return (
            Boolean(module) &&
            typeof module.type === "string" &&
            module.type.startsWith("html")
          );
        },
      );

    if (isPage) {
      continue;
    }

    const chunks = [...loadedChunks(entrypoint)];

    const runtime = entrypoint.getRuntimeChunk();

    // Its own chunk, since a page's chunk shares a runtime chunk's script
    // without being one.
    entrypoints[name] = {
      scripts: emitsScript(entrypoint.getEntrypointChunk()),
      clients: chunks.filter((chunk) => hasClient(compilation, chunk)).length,
      ownClients: entrypoint.chunks.filter((chunk) =>
        hasClient(compilation, chunk),
      ).length,
      hot: chunks.some((chunk) => hasHotRuntime(compilation, chunk)),
      runtime: Boolean(runtime) && emitsScript(runtime),
    };
  }

  return { pages, entrypoints };
}

/**
 * @param {string[]} files emitted files
 * @returns {Record<string, number>} how many of each extension
 */
function byExtension(files) {
  /** @type {Record<string, number>} */
  const counts = {};

  for (const file of files) {
    const extension = path.extname(file);

    counts[extension] = (counts[extension] || 0) + 1;
  }

  return counts;
}

describe("adding the client to each kind of entry point", () => {
  /** @type {string} */
  let context;

  beforeEach(() => {
    // macOS links the temp directory elsewhere; the watcher reports real paths.
    context = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "wdm-entry-kinds-"),
    );

    for (const [name, source] of Object.entries(FILES)) {
      fs.writeFileSync(path.join(context, name), source);
    }
  });

  afterEach(() => {
    fs.rmSync(context, { recursive: true, force: true });
  });

  /**
   * @param {import("webpack").Configuration} config webpack configuration
   * @param {{ client?: boolean, hot?: Record<string, unknown>, log?: Record<string, unknown>, legacy?: boolean, standIn?: boolean }=} options with the client injected, or `HotModuleReplacementPlugin` alone; `legacy` as webpack before `RuntimeEntryPlugin`; `standIn` with a stand-in for it
   * @returns {import("webpack").Compiler} a compiler writing to memory
   */
  function create(
    config,
    {
      client = true,
      hot = HOT,
      log = logger,
      legacy = false,
      standIn = false,
    } = {},
  ) {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context,
      target: "web",
      infrastructureLogging: { level: "none" },
      stats: "none",
      experiments: { css: true, html: true },
      module: { rules: ASSET_RULES },
      ...config,
      output: { path: path.join(context, "dist"), ...config.output },
    });

    compiler.outputFileSystem = createFsFromVolume(new Volume());

    // As webpack before `RuntimeEntryPlugin`, which the middleware then
    // places the client for.
    if (legacy) {
      compiler.webpack = new Proxy(compiler.webpack, {
        get: (target, key) =>
          key === "RuntimeEntryPlugin" ? undefined : target[key],
      });
    }

    if (standIn) {
      compiler.webpack = new Proxy(compiler.webpack, {
        get: (target, key) =>
          key === "RuntimeEntryPlugin"
            ? RuntimeEntryPluginStandIn
            : target[key],
      });
    }

    if (client) {
      injectHotClient([compiler], hot, log);
    } else {
      new webpack.HotModuleReplacementPlugin().apply(compiler);
    }

    return compiler;
  }

  /**
   * @param {import("webpack").Compiler} compiler compiler
   * @returns {Promise<import("webpack").Compilation>} the compilation built
   */
  function build(compiler) {
    return new Promise((resolve, reject) => {
      compiler.run((error, stats) => {
        compiler.close(() => {});

        if (error) {
          reject(error);
        } else {
          resolve(stats.compilation);
        }
      });
    });
  }

  /**
   * Every page that loads a script, and every entry point that emits one,
   * runs exactly one client and a runtime that applies its updates; anything
   * that loads no script has none.
   * @param {import("webpack").Compiler} compiler the compiler that built it
   * @param {import("webpack").Compilation} compilation compilation
   * @param {string[]=} withoutRuntime entry points webpack emits no runtime for
   */
  function expectOneClientWhereScriptsRun(
    compiler,
    compilation,
    withoutRuntime = [],
  ) {
    const { pages, entrypoints } = inspect(
      compilation,
      compiler.outputFileSystem,
      compiler.options.output.path,
    );

    for (const [file, page] of Object.entries(pages)) {
      const expected =
        page.scripts > 0
          ? { scripts: page.scripts, clients: 1, hot: true }
          : // Its chunks hold a runtime it never emits, as a script would.
            { scripts: 0, clients: 0, hot: page.hot };

      assert.deepStrictEqual({ file, ...page }, { file, ...expected });
    }

    for (const [name, entrypoint] of Object.entries(entrypoints)) {
      // One that emits no script has no client of its own; the chunks of one
      // it depends on may hold theirs.
      const expected = entrypoint.scripts
        ? {
            scripts: true,
            clients: 1,
            ownClients: entrypoint.ownClients,
            hot: true,
            runtime: !withoutRuntime.includes(name),
          }
        : {
            scripts: false,
            clients: entrypoint.clients,
            ownClients: 0,
            hot: entrypoint.hot,
            runtime: entrypoint.runtime,
          };

      assert.deepStrictEqual({ name, ...entrypoint }, { name, ...expected });
    }
  }

  for (const [title, config, known = {}] of SCENARIOS) {
    describe(`${title}`, () => {
      it("builds without an error or a warning", async () => {
        const compilation = await build(create(config));

        assert.deepStrictEqual(compilation.errors, []);
        assert.deepStrictEqual(compilation.warnings, []);
      });

      // eslint-disable-next-line node-test/require-assertion -- the helper asserts
      it("runs one client wherever a script runs, and none elsewhere", async () => {
        const compiler = create(config);
        const compilation = await build(compiler);

        expectOneClientWhereScriptsRun(
          compiler,
          compilation,
          known.withoutRuntime,
        );
      });
    });
  }

  // Webpack before 5.106 has neither method: hiding them from each module
  // while the client is added emulates it.
  const sharedOrRemote = SCENARIOS.filter(([title]) =>
    / (shared|remote) module$/.test(title),
  );

  for (const [title, config] of sharedOrRemote) {
    describe(`${title}, without basic or fresh source types`, () => {
      it("runs one client wherever a script runs, and none elsewhere", async () => {
        const methods = ["getSourceBasicTypes", "getReferencedSourceTypes"];
        const hideTypes = {
          apply(/** @type {import("webpack").Compiler} */ compiler) {
            compiler.hooks.thisCompilation.tap(
              "test",
              (/** @type {import("webpack").Compilation} */ compilation) => {
                compilation.hooks.succeedModule.tap(
                  "test",
                  (/** @type {import("webpack").Module} */ module) => {
                    for (const method of methods) module[method] = undefined;
                  },
                );
              },
            );
            compiler.hooks.finishMake.tap(
              { name: "test", stage: 1000 },
              (/** @type {import("webpack").Compilation} */ compilation) => {
                for (const module of compilation.modules) {
                  for (const method of methods) delete module[method];
                }
              },
            );
          },
        };
        // Such a webpack has no `RuntimeEntryPlugin` either.
        const compiler = create(
          { ...config, plugins: [...config.plugins, hideTypes] },
          { legacy: true },
        );
        const compilation = await build(compiler);

        assert.deepStrictEqual(compilation.errors, []);
        expectOneClientWhereScriptsRun(compiler, compilation);
      });
    });
  }

  // Without the one whose runtime webpack alone does not emit.
  const emittedWithoutClient = SCENARIOS.filter(
    ([, , known = {}]) =>
      !known.runtimeOnlyWithClient && !known.scriptOnlyWithClient,
  );

  for (const [title, config] of emittedWithoutClient) {
    describe(`${title}`, () => {
      it("emits no file the build would not emit without the client", async () => {
        const withClient = await build(create(config));
        const without = await build(create(config, { client: false }));

        // By extension, not by name: a chunk split out of shared modules is
        // named after them, and the client is one of them.
        assert.deepStrictEqual(
          byExtension(Object.keys(withClient.assets)),
          byExtension(Object.keys(without.assets)),
        );
      });
    });
  }

  (hasRuntimeEntryPlugin ? describe : describe.skip)(
    "a page with no script of its own",
    () => {
      for (const [title, page] of [
        ["of markup only", "markup.html"],
        ["linking only a stylesheet", "style-only.html"],
      ]) {
        it(`gets a script running the client, ${title}`, async () => {
          const compiler = create({ entry: { main: `./${page}` } });
          const compilation = await build(compiler);
          const read = (/** @type {string} */ file) =>
            compiler.outputFileSystem
              .readFileSync(path.join(context, "dist", file))
              .toString();
          const html = read(page);
          const scripts = [
            ...html.matchAll(/<script\b[^>]*\bsrc="?([^"\s>]+)/g),
          ].map(([, src]) => src);

          assert.deepStrictEqual(compilation.errors, []);
          assert.strictEqual(scripts.length, 1);
          // The chunk that script is, holding the client.
          const chunk = [...compilation.chunks].find((item) =>
            item.files.has(scripts[0]),
          );
          const modules = compilation.chunkGraph.getChunkModules(chunk);

          assert.strictEqual(
            modules.some(
              (module) =>
                typeof module.resource === "string" &&
                module.resource.split("?", 1)[0] === CLIENT,
            ),
            true,
          );
          expectOneClientWhereScriptsRun(compiler, compilation);
        });
      }

      it("gets none when 'hot.entries' leaves it out", async () => {
        const compiler = create(
          { entry: { main: "./markup.html" } },
          { hot: { ...HOT, entries: [] } },
        );
        const compilation = await build(compiler);
        const html = compiler.outputFileSystem
          .readFileSync(path.join(context, "dist", "markup.html"))
          .toString();

        assert.deepStrictEqual(compilation.errors, []);
        assert.doesNotMatch(html, /<script/);
      });
    },
  );

  it("gives a stylesheet's entry point no client when 'hot.entries' names it", async () => {
    const compiler = create(
      { entry: { app: "./a.js", style: "./style.css" } },
      { hot: { ...HOT, entries: ["app", "style"] } },
    );
    const compilation = await build(compiler);

    assert.deepStrictEqual(compilation.errors, []);
    assert.strictEqual(compilation.getAsset("style.js"), undefined);
    expectOneClientWhereScriptsRun(compiler, compilation);
  });

  it("gives the client to the entry point holding the runtime of one 'hot.entries' names", async () => {
    const compiler = create(
      {
        entry: {
          shared: "./shared.js",
          app: { import: "./uses-shared.js", dependOn: "shared" },
        },
      },
      { hot: { ...HOT, entries: ["app"] } },
    );
    const compilation = await build(compiler);
    // Across the chunks a page loading `app` loads, its runtime's among them.
    const app = compilation.entrypoints.get("app");
    const clients = [...new Set([...app.chunks, app.getRuntimeChunk()])]
      .flatMap((chunk) => compilation.chunkGraph.getChunkModules(chunk))
      .filter(
        (module) =>
          typeof module.resource === "string" &&
          module.resource.split("?", 1)[0] === CLIENT,
      );

    assert.deepStrictEqual(compilation.errors, []);
    assert.strictEqual(clients.length, 1);
  });

  it("says a token went to no client when only a stylesheet sits beside a client every entry point gets", async () => {
    /** @type {string[]} */
    const warnings = [];
    const compiler = create(
      {
        entry: { style: "./style.css" },
        plugins: [
          new webpack.EntryPlugin(context, CLIENT, { name: undefined }),
        ],
      },
      {
        hot: { ...HOT, token: "a-token" },
        log: { ...logger, warn: (message) => warnings.push(message) },
      },
    );
    const compilation = await build(compiler);

    assert.deepStrictEqual(compilation.errors, []);
    assert.strictEqual(
      warnings.filter((message) => message.includes("'hot.token'")).length,
      1,
    );
  });

  for (const [title, entry, count] of [
    ["says", { app: [CLIENT, "./a.js"] }, 1],
    ["says nothing", { app: "./a.js" }, 0],
  ]) {
    it(`${title} a token went to no client when every entry point already had one`, async () => {
      /** @type {string[]} */
      const warnings = [];
      const compiler = create(
        { entry },
        {
          hot: { ...HOT, token: "a-token" },
          log: { ...logger, warn: (message) => warnings.push(message) },
        },
      );
      const compilation = await build(compiler);

      assert.deepStrictEqual(compilation.errors, []);
      assert.strictEqual(
        warnings.filter((message) => message.includes("'hot.token'")).length,
        count,
      );
    });
  }

  // No client is left without the token: none was meant to be there.
  it("says nothing about a token when only stylesheets and assets are built", async () => {
    /** @type {string[]} */
    const warnings = [];
    const compiler = create(
      { entry: { style: "./style.css", image: "./image.svg" } },
      {
        hot: { ...HOT, token: "a-token" },
        log: { ...logger, warn: (message) => warnings.push(message) },
      },
    );
    const compilation = await build(compiler);

    assert.deepStrictEqual(compilation.errors, []);
    assert.deepStrictEqual(warnings, []);
  });

  it("gives a stylesheet a script depending on holds the runtime its script", async () => {
    const config = {
      entry: {
        style: "./style.css",
        app: { import: "./a.js", dependOn: "style" },
      },
    };
    const withClient = await build(create(config));
    const without = await build(create(config, { client: false }));

    // The runtime both share is in the stylesheet's chunk, which webpack
    // emits a script for, with the client or without it.
    assert.deepStrictEqual(withClient.errors, []);
    assert.strictEqual(
      withClient.entrypoints.get("app").getRuntimeChunk().name,
      "style",
    );
    assert.deepStrictEqual(Object.keys(withClient.assets).toSorted(), [
      "app.js",
      "style.css",
      "style.js",
    ]);
    assert.deepStrictEqual(Object.keys(without.assets).toSorted(), [
      "app.js",
      "style.css",
      "style.js",
    ]);
  });

  const EDITS = {
    "a.js": 'console.log("a, edited");',
    "shared.js": "export const shared = 2;",
    "style.css": "body { color: green; }",
    "styled.html":
      '<!doctype html><html><head><title>styled, edited</title><link rel="stylesheet" href="./style.css"></head><body><script src="./a.js"></script></body></html>',
    "page.html":
      '<!doctype html><html><head><title>page, edited</title></head><body><script src="./a.js"></script></body></html>',
  };

  /**
   * Builds in watch mode, writes `source` to `file`, and waits for the rebuild.
   * @param {import("webpack").Configuration} config webpack configuration
   * @param {string} file the file to change
   * @param {string} source its new content
   * @param {{ legacy?: boolean }=} options as for `create`
   * @returns {Promise<{ compiler: Record<string, unknown>, compilation: Record<string, unknown> }>} the compiler and its rebuild
   */
  function rebuild(config, file, source, options = {}) {
    const compiler = create(config, options);
    const changed = path.join(context, file);
    let builds = 0;
    let written = false;
    // The fixtures were written just before, so the watcher may rebuild once
    // for them first: wait for a run that started after the change and saw it.
    let sawChange = false;

    compiler.hooks.watchRun.tap("test", () => {
      // Match by ending too, in case the watcher reports a linked path.
      sawChange =
        written &&
        [...(compiler.modifiedFiles || [])].some(
          (/** @type {string} */ modified) =>
            modified === changed || modified.endsWith(`${path.sep}${file}`),
        );
    });

    return new Promise((resolve, reject) => {
      const watching = compiler.watch(
        {},
        (
          /** @type {Error | null} */ error,
          /** @type {import("webpack").Stats} */ stats,
        ) => {
          if (error) {
            watching.close(() => reject(error));

            return;
          }

          builds++;

          if (builds === 1) {
            // Past the watcher's start, so the change is seen as one.
            setTimeout(() => {
              if (fs.existsSync(context)) {
                fs.writeFileSync(changed, source);
                written = true;
              }
            }, 300);
          } else if (sawChange) {
            watching.close(() =>
              resolve({ compiler, compilation: stats.compilation }),
            );
          }
        },
      );
    });
  }

  // What editing each file a build reads does across a rebuild.
  for (const [title, config, files] of [
    [
      "a page linking a stylesheet",
      { entry: "./styled.html" },
      ["a.js", "style.css", "styled.html"],
    ],
    [
      "a page depending on a script",
      {
        entry: {
          shared: "./shared.js",
          page: { import: "./page.html", dependOn: "shared" },
        },
      },
      ["a.js", "shared.js", "page.html"],
    ],
    [
      "a script depending on a stylesheet",
      {
        entry: {
          style: "./style.css",
          app: { import: "./a.js", dependOn: "style" },
        },
      },
      ["a.js", "style.css"],
    ],
    [
      "a script and a stylesheet with `output.html`",
      { entry: { main: ["./a.js", "./style.css"] }, output: { html: true } },
      ["a.js", "style.css"],
    ],
  ]) {
    describe(`across rebuilds: ${title}`, () => {
      for (const file of files) {
        const source = /** @type {Record<string, string>} */ (EDITS)[file];

        it(`keeps one client after ${file} changes`, async () => {
          const { compiler, compilation } = await rebuild(config, file, source);

          assert.deepStrictEqual(compilation.errors, []);
          expectOneClientWhereScriptsRun(compiler, compilation);
        });
      }
    });
  }

  // A stylesheet's source types follow the modules importing it, and webpack
  // keeps them cached while the stylesheet itself is unchanged.
  // Webpack before 5.108 has no fresh types to read: hiding them emulates it.
  for (const [title, hideFreshTypes] of [
    ["", false],
    [", without fresh source types", true],
  ]) {
    it(`gives a stylesheet's entry point the client once a script imports its exports${title}`, async () => {
      const { prototype } = webpack.NormalModule;
      const own = Object.getOwnPropertyDescriptor(
        prototype,
        "getReferencedSourceTypes",
      );

      if (hideFreshTypes) {
        prototype.getReferencedSourceTypes = undefined;
      }

      try {
        const { compiler, compilation } = await rebuild(
          { entry: { style: "./themed.module.css", app: "./a.js" } },
          "a.js",
          'import * as theme from "./themed.module.css";\nconsole.log(theme);',
          // Such a webpack has no `RuntimeEntryPlugin` either.
          { legacy: hideFreshTypes },
        );

        assert.deepStrictEqual(compilation.errors, []);
        assert.ok(Object.keys(compilation.assets).includes("style.js"));
        expectOneClientWhereScriptsRun(compiler, compilation);
      } finally {
        if (own) {
          Object.defineProperty(prototype, "getReferencedSourceTypes", own);
        } else {
          delete prototype.getReferencedSourceTypes;
        }
      }
    });
  }

  // The path taken on webpack with `RuntimeEntryPlugin`, run on any webpack.
  describe("through a stand-in for webpack's 'RuntimeEntryPlugin'", () => {
    /**
     * @param {import("webpack").Compilation} compilation compilation
     * @param {string} name entry point
     * @returns {number} how many clients its chunks and runtime chunk hold
     */
    function clients(compilation, name) {
      const entrypoint = compilation.entrypoints.get(name);

      return [...new Set([...entrypoint.chunks, entrypoint.getRuntimeChunk()])]
        .flatMap((chunk) => compilation.chunkGraph.getChunkModules(chunk))
        .filter(
          (module) =>
            typeof module.resource === "string" &&
            module.resource.split("?", 1)[0] === CLIENT,
        ).length;
    }

    /**
     * @param {import("webpack").Configuration} config webpack configuration
     * @param {import("../src/hot").HotOptions=} hot hot options
     * @returns {Promise<{ compilation: Record<string, unknown>, warnings: string[] }>} the build and what it warned
     */
    async function buildWith(config, hot = HOT) {
      /** @type {string[]} */
      const warnings = [];
      const compilation = await build(
        create(config, {
          hot,
          standIn: true,
          log: { ...logger, warn: (message) => warnings.push(message) },
        }),
      );

      assert.deepStrictEqual(compilation.errors, []);

      return { compilation, warnings };
    }

    it("gives each entry point one client", async () => {
      const { compilation } = await buildWith({
        entry: { app: "./a.js", other: "./b.js" },
      });

      assert.strictEqual(clients(compilation, "app"), 1);
      assert.strictEqual(clients(compilation, "other"), 1);
    });

    for (const [title, entries] of [
      ["a list", ["app"]],
      ["a function", (/** @type {string} */ name) => name === "app"],
    ]) {
      it(`gives it only to those 'hot.entries' names, as ${title}`, async () => {
        const { compilation } = await buildWith(
          { entry: { app: "./a.js", other: "./b.js" } },
          { ...HOT, entries },
        );

        assert.strictEqual(clients(compilation, "app"), 1);
        assert.strictEqual(clients(compilation, "other"), 0);
      });
    }

    it("gives it to the entry point holding the runtime of one 'hot.entries' names", async () => {
      const { compilation } = await buildWith(
        {
          entry: {
            shared: "./shared.js",
            app: { import: "./uses-shared.js", dependOn: "shared" },
          },
        },
        { ...HOT, entries: ["app"] },
      );

      assert.strictEqual(clients(compilation, "app"), 1);
    });

    it("gives none to the entry point a stylesheet 'hot.entries' names depends on", async () => {
      const { compilation } = await buildWith(
        {
          entry: {
            app: "./a.js",
            style: { import: "./style.css", dependOn: "app" },
          },
        },
        { ...HOT, entries: ["style"] },
      );

      assert.strictEqual(clients(compilation, "app"), 0);
    });

    it("gives one to the entry point such a stylesheet depends on when every entry point gets a script", async () => {
      const { compilation } = await buildWith(
        {
          entry: {
            app: "./a.js",
            style: { import: "./style.css", dependOn: "app" },
          },
          plugins: [
            {
              apply(/** @type {import("webpack").Compiler} */ compiler) {
                new webpack.EntryPlugin(compiler.context, "./b.js", {
                  name: undefined,
                }).apply(compiler);
              },
            },
          ],
        },
        { ...HOT, entries: ["style"] },
      );

      assert.strictEqual(clients(compilation, "app"), 1);
    });

    it("follows 'dependOn' through entry points to the one holding the runtime", async () => {
      const { compilation } = await buildWith(
        {
          entry: {
            base: "./b.js",
            shared: { import: "./shared.js", dependOn: "base" },
            app: { import: "./uses-shared.js", dependOn: "shared" },
            other: { import: "./a.js", dependOn: "shared" },
          },
        },
        { ...HOT, entries: ["app", "other"] },
      );

      assert.strictEqual(
        compilation.entrypoints.get("app").getRuntimeChunk().name,
        "base",
      );
      assert.strictEqual(clients(compilation, "app"), 1);
      assert.strictEqual(clients(compilation, "other"), 1);
    });

    it("gives it to the script of a page 'hot.entries' names", async () => {
      const { compilation } = await buildWith(
        { entry: { page: "./page.html" } },
        { ...HOT, entries: ["page"] },
      );
      const scripts = [...compilation.entrypoints.keys()].filter(
        (name) => name !== "page",
      );

      assert.strictEqual(
        scripts.reduce((sum, name) => sum + clients(compilation, name), 0),
        1,
      );
    });

    for (const [title, entry, plugins, count] of [
      ["every entry point already had one", { app: [CLIENT, "./a.js"] }, [], 1],
      ["none was added", { app: "./a.js" }, [], 0],
      [
        "only a stylesheet sits beside a client every entry point gets",
        { style: "./style.css" },
        [new webpack.EntryPlugin(context, CLIENT, { name: undefined })],
        1,
      ],
      [
        "only stylesheets and assets are built",
        { style: "./style.css", image: "./image.svg" },
        [],
        0,
      ],
    ]) {
      it(`warns about a token that went to no client when ${title}`, async () => {
        const { warnings } = await buildWith(
          { entry, plugins },
          { ...HOT, token: "a-token" },
        );

        assert.strictEqual(
          warnings.filter((message) => message.includes("'hot.token'")).length,
          count,
        );
      });
    }
  });
});
