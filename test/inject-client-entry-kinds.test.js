import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Volume, createFsFromVolume } from "memfs";
import webpack from "webpack";

import { injectHotClient } from "../src/utils";

import webpackSince from "./helpers/webpack-since";

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

const CLIENT = path.resolve(__dirname, "../client/index.js");

const HOT = { path: "/__webpack_hmr", transport: "sse" };

/** @type {EXPECTED_ANY} */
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
  "named-script.html":
    '<!doctype html><html><head><title>named</title></head><body><!-- webpackChunkName: "main.hot-client" --><script src="./a.js"></script></body></html>',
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
/** @type {[string, EXPECTED_ANY, { runtimeOnlyWithClient?: boolean, withoutRuntime?: string[], clientOfItsOwn?: boolean }?][]} */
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
  // From webpack 5.114.5 a page with no script loads the entry points it
  // depends on, and one holding the client is added for it.
  [
    "a page of markup only",
    { entry: "./markup.html" },
    { clientOfItsOwn: webpackSince("5.114.5") },
  ],
  ["a page with an inline script", { entry: "./inline.html" }],
  ["a page linking a stylesheet", { entry: "./styled.html" }],
  [
    "a page linking only a stylesheet",
    { entry: "./style-only.html" },
    { clientOfItsOwn: webpackSince("5.114.5") },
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
          apply(/** @type {EXPECTED_ANY} */ compiler) {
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
 * @param {EXPECTED_ANY} compilation compilation
 * @param {EXPECTED_ANY} chunk chunk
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
 * @param {EXPECTED_ANY} compilation compilation
 * @param {EXPECTED_ANY} chunk chunk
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
 * @param {EXPECTED_ANY} chunk chunk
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
 * @param {EXPECTED_ANY} entrypoint entry point
 * @returns {Set<EXPECTED_ANY>} its chunks and its parents'
 */
function loadedChunks(entrypoint) {
  /** @type {Set<EXPECTED_ANY>} */
  const chunks = new Set();
  /** @type {Set<EXPECTED_ANY>} */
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
 * @param {EXPECTED_ANY} compilation compilation
 * @param {EXPECTED_ANY} outputFileSystem where the build was written
 * @param {string} outputPath output directory
 * @returns {{ pages: Record<string, { scripts: number, clients: number, hot: boolean }>, entrypoints: Record<string, { scripts: boolean, clients: number, ownClients: number, hot: boolean, runtime: boolean }> }} the clients each one runs
 */
function inspect(compilation, outputFileSystem, outputPath) {
  /** @type {Map<string, EXPECTED_ANY>} */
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
      .dependencies.some((/** @type {EXPECTED_ANY} */ dependency) => {
        const module = compilation.moduleGraph.getModule(dependency);

        return (
          Boolean(module) &&
          typeof module.type === "string" &&
          module.type.startsWith("html")
        );
      });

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
   * @param {EXPECTED_ANY} config webpack configuration
   * @param {{ client?: boolean, hot?: EXPECTED_ANY, log?: EXPECTED_ANY, release?: string }=} options with the client injected, or `HotModuleReplacementPlugin` alone, and the webpack release it reads
   * @returns {EXPECTED_ANY} a compiler writing to memory
   */
  function create(
    config,
    { client = true, hot = HOT, log = logger, release = undefined } = {},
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

    // The release the client reads, in place of the installed one.
    if (release !== undefined) {
      compiler.webpack = Object.create(compiler.webpack, {
        version: { value: release },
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
   * @param {EXPECTED_ANY} compiler compiler
   * @returns {Promise<EXPECTED_ANY>} the compilation built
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
   * @param {EXPECTED_ANY} compiler the compiler that built it
   * @param {EXPECTED_ANY} compilation compilation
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

      expect({ file, ...page }).toStrictEqual({ file, ...expected });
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

      expect({ name, ...entrypoint }).toStrictEqual({ name, ...expected });
    }
  }

  describe.each(SCENARIOS)("%s", (_title, config, known = {}) => {
    it("builds without an error or a warning", async () => {
      const compilation = await build(create(config));

      expect(compilation.errors).toStrictEqual([]);
      expect(compilation.warnings).toStrictEqual([]);
    });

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

  // Webpack before 5.106 has neither method: hiding them from each module
  // while the client is added emulates it.
  describe.each(
    SCENARIOS.filter(([title]) => / (shared|remote) module$/.test(title)),
  )("%s, without basic or fresh source types", (_title, config) => {
    it("runs one client wherever a script runs, and none elsewhere", async () => {
      const methods = ["getSourceBasicTypes", "getReferencedSourceTypes"];
      const hideTypes = {
        apply(/** @type {EXPECTED_ANY} */ compiler) {
          compiler.hooks.thisCompilation.tap(
            "test",
            (/** @type {EXPECTED_ANY} */ compilation) => {
              compilation.hooks.succeedModule.tap(
                "test",
                (/** @type {EXPECTED_ANY} */ module) => {
                  for (const method of methods) module[method] = undefined;
                },
              );
            },
          );
          compiler.hooks.finishMake.tap(
            { name: "test", stage: 1000 },
            (/** @type {EXPECTED_ANY} */ compilation) => {
              for (const module of compilation.modules) {
                for (const method of methods) delete module[method];
              }
            },
          );
        },
      };
      const compiler = create({
        ...config,
        plugins: [...config.plugins, hideTypes],
      });
      const compilation = await build(compiler);

      expect(compilation.errors).toStrictEqual([]);
      expectOneClientWhereScriptsRun(compiler, compilation);
    });
  });

  // Without the one whose runtime webpack alone does not emit.
  describe.each(
    SCENARIOS.filter(([, , known = {}]) => !known.runtimeOnlyWithClient),
  )("%s", (_title, config, known = {}) => {
    it("emits no file the build would not emit without the client", async () => {
      const withClient = await build(create(config));
      const without = await build(create(config, { client: false }));
      const expected = byExtension(Object.keys(without.assets));

      // A page with no script loads one holding the client.
      if (known.clientOfItsOwn) {
        expected[".js"] = (expected[".js"] || 0) + 1;
      }

      // By extension, not by name: a chunk split out of shared modules is
      // named after them, and the client is one of them.
      expect(byExtension(Object.keys(withClient.assets))).toStrictEqual(
        expected,
      );
    });
  });

  describe("a page with no script", () => {
    it.each([
      ["of markup only", "./markup.html"],
      ["linking only a stylesheet", "./style-only.html"],
    ])(
      "%s depends on an entry point holding the client, from webpack 5.114.5",
      async (_title, page) => {
        const compilation = await build(
          create({ entry: page }, { release: "5.114.5" }),
        );
        const client = compilation.entries.get("main.hot-client");

        expect(compilation.errors).toStrictEqual([]);
        expect(compilation.entries.get("main").options.dependOn).toStrictEqual([
          "main.hot-client",
        ]);
        expect(
          client.dependencies.map(
            (/** @type {EXPECTED_ANY} */ dependency) =>
              compilation.moduleGraph.getModule(dependency).resource,
          ),
        ).toStrictEqual([expect.stringContaining(CLIENT)]);
      },
    );

    it.each([
      ["a runtime of its own", { runtime: "rt" }, {}],
      ["`optimization.runtimeChunk`", {}, { runtimeChunk: "single" }],
    ])(
      "with %s leaves the runtime to the entry point it depends on",
      async (_title, options, optimization) => {
        const compilation = await build(
          create(
            {
              entry: { main: { import: "./markup.html", ...options } },
              optimization,
            },
            { release: "5.114.5" },
          ),
        );

        expect(compilation.errors).toStrictEqual([]);
        expect(compilation.entries.get("main").options.runtime).toBeUndefined();
        expect(
          compilation.entries.get("main.hot-client").options.runtime,
        ).toBeDefined();
      },
    );

    it.each([
      [
        "its own runtime",
        { main: { import: "./markup.html", runtime: "main.hot-client" } },
        {},
      ],
      [
        "another entry point's runtime",
        {
          main: "./markup.html",
          other: { import: "./a.js", runtime: "main.hot-client" },
        },
        {},
      ],
      [
        "a fixed output file name",
        { main: "./markup.html", other: "./a.js" },
        { filename: "bundle.js" },
      ],
      [
        "a file name a function fixes",
        { main: "./markup.html", other: "./a.js" },
        { filename: () => "bundle.js" },
      ],
      [
        "a file name a function can't tell",
        { main: "./markup.html", other: "./a.js" },
        {
          filename: (/** @type {EXPECTED_ANY} */ data) =>
            data.chunk.hash.slice(0, 1) && "[name].js",
        },
      ],
      [
        "another entry point's own file name",
        {
          main: "./markup.html",
          other: { import: "./a.js", filename: "main.hot-client.js" },
        },
        {},
      ],
      [
        "a script another page names",
        { main: "./markup.html", other: "./named-script.html" },
        {},
      ],
    ])(
      "gets none when the client's entry point would clash with %s",
      async (_title, entry, output) => {
        const compilation = await build(
          create({ entry, output }, { release: "5.114.5" }),
        );

        expect(compilation.errors).toStrictEqual([]);
        expect(
          compilation.entries.get("main").options.dependOn,
        ).toBeUndefined();
      },
    );

    it("gets one under a fixed file name no other script uses", async () => {
      const compilation = await build(
        create(
          { entry: "./markup.html", output: { filename: "bundle.js" } },
          { release: "5.114.5" },
        ),
      );

      expect(compilation.errors).toStrictEqual([]);
      expect(compilation.entries.has("main.hot-client")).toBe(true);
      expect(compilation.assets["bundle.js"]).toBeDefined();
    });

    it("gets one under a fixed file name a hash keeps apart", async () => {
      const compilation = await build(
        create(
          {
            entry: { main: "./markup.html", other: "./a.js" },
            output: { filename: "bundle.[contenthash].js" },
          },
          { release: "5.114.5" },
        ),
      );

      expect(compilation.errors).toStrictEqual([]);
      expect(compilation.entries.get("main").options.dependOn).toStrictEqual([
        "main.hot-client",
      ]);
    });

    it("fails the build when the client's entry point can't be added", async () => {
      const compiler = create(
        {
          entry: "./markup.html",
          plugins: [
            {
              apply(/** @type {EXPECTED_ANY} */ refusing) {
                refusing.hooks.thisCompilation.tap(
                  "refuse",
                  (/** @type {EXPECTED_ANY} */ compilation) => {
                    const addEntry = compilation.addEntry.bind(compilation);

                    compilation.addEntry = (
                      /** @type {EXPECTED_ANY[]} */ ...args
                    ) =>
                      args[2].name === "main.hot-client"
                        ? args[3](new Error("refused"))
                        : addEntry(...args);
                  },
                );
              },
            },
          ],
        },
        { release: "5.114.5" },
      );

      await expect(build(compiler)).rejects.toThrow("refused");
    });

    it("says nothing about a token it gave the client with", async () => {
      /** @type {string[]} */
      const warnings = [];
      const compilation = await build(
        create(
          { entry: "./markup.html" },
          {
            hot: { ...HOT, token: "a-token" },
            log: { ...logger, warn: (message) => warnings.push(message) },
            release: "5.114.5",
          },
        ),
      );

      expect(compilation.errors).toStrictEqual([]);
      expect(compilation.entries.has("main.hot-client")).toBe(true);
      expect(warnings).toStrictEqual([]);
    });

    it.each([
      ["5.114.6-beta.1", true],
      ["5.115.0-rc.1", true],
      ["6.0.0", true],
      ["5.114.5-beta.1", false],
    ])("with webpack %s gets one: %s", async (release, expected) => {
      const compilation = await build(
        create({ entry: "./markup.html" }, { release }),
      );

      expect(compilation.entries.has("main.hot-client")).toBe(expected);
    });

    it.each([
      ["before webpack 5.114.5", "5.114.4", "./markup.html", {}],
      ["with a script", "5.114.5", "./page.html", {}],
      [
        "that `hot.entries` leaves out",
        "5.114.5",
        "./markup.html",
        { entries: [] },
      ],
    ])("gets none %s", async (_title, release, page, hot) => {
      const compilation = await build(
        create({ entry: page }, { hot: { ...HOT, ...hot }, release }),
      );

      expect(compilation.errors).toStrictEqual([]);
      expect(compilation.entries.has("main.hot-client")).toBe(false);
      expect(compilation.entries.get("main").options.dependOn).toBeUndefined();
    });
  });

  it("gives a stylesheet's entry point no client when 'hot.entries' names it", async () => {
    const compiler = create(
      { entry: { app: "./a.js", style: "./style.css" } },
      { hot: { ...HOT, entries: ["app", "style"] } },
    );
    const compilation = await build(compiler);

    expect(compilation.errors).toStrictEqual([]);
    expect(compilation.getAsset("style.js")).toBeUndefined();
    expectOneClientWhereScriptsRun(compiler, compilation);
  });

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

    expect(compilation.errors).toStrictEqual([]);
    expect(warnings).toStrictEqual([]);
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
    // alone emits no script for; given the client, it emits one.
    expect(withClient.errors).toStrictEqual([]);
    expect(withClient.entrypoints.get("app").getRuntimeChunk().name).toBe(
      "style",
    );
    expect(Object.keys(withClient.assets).toSorted()).toStrictEqual([
      "app.js",
      "style.css",
      "style.js",
    ]);
    expect(Object.keys(without.assets).toSorted()).toStrictEqual([
      "app.js",
      "style.css",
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
   * @param {EXPECTED_ANY} config webpack configuration
   * @param {string} file the file to change
   * @param {string} source its new content
   * @returns {Promise<{ compiler: EXPECTED_ANY, compilation: EXPECTED_ANY }>} the compiler and its rebuild
   */
  function rebuild(config, file, source) {
    const compiler = create(config);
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
          /** @type {EXPECTED_ANY} */ stats,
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
  describe.each([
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
  ])("across rebuilds: %s", (_title, config, files) => {
    it.each(
      /** @type {string[]} */ (files).map((file) => [
        file,
        /** @type {Record<string, string>} */ (EDITS)[file],
      ]),
    )("keeps one client after %s changes", async (file, source) => {
      const { compiler, compilation } = await rebuild(config, file, source);

      expect(compilation.errors).toStrictEqual([]);
      expectOneClientWhereScriptsRun(compiler, compilation);
    });
  });

  // A stylesheet's source types follow the modules importing it, and webpack
  // keeps them cached while the stylesheet itself is unchanged.
  // Webpack before 5.108 has no fresh types to read: hiding them emulates it.
  it.each([
    ["", false],
    [", without fresh source types", true],
  ])(
    "gives a stylesheet's entry point the client once a script imports its exports%s",
    async (_title, hideFreshTypes) => {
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
        );

        expect(compilation.errors).toStrictEqual([]);
        expect(Object.keys(compilation.assets)).toContain("style.js");
        expectOneClientWhereScriptsRun(compiler, compilation);
      } finally {
        if (own) {
          Object.defineProperty(prototype, "getReferencedSourceTypes", own);
        } else {
          delete prototype.getReferencedSourceTypes;
        }
      }
    },
  );
});
