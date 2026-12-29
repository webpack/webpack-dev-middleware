import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Volume, createFsFromVolume } from "memfs";
import webpack from "webpack";

import { injectHotClient } from "../src/utils";

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

const CLIENT = path.resolve(__dirname, "../client/index.js");

const HOT = { path: "/__webpack_hmr", transport: "sse" };

/** @type {EXPECTED_ANY} */
const logger = { warn: () => {}, log: () => {} };

// Real builds, for what a build decides that a configuration does not say: an
// `entry` function's entries, an alias, a child compiler's compilation, a
// rebuild. `inject-client.test.js` covers the rest without building. Each runs
// through webpack's `RuntimeEntryPlugin` and as webpack before it, which the
// middleware places the client for itself.
describe.each([
  ["through webpack's 'RuntimeEntryPlugin'", false],
  ["as webpack before 'RuntimeEntryPlugin'", true],
])("adding the client in a build, %s", (_title, legacy) => {
  /** @type {string} */
  let context;

  beforeEach(() => {
    context = fs.mkdtempSync(path.join(os.tmpdir(), "wdm-inject-build-"));

    for (const name of ["a.js", "b.js", "child.js"]) {
      fs.writeFileSync(path.join(context, name), `console.log("${name}");`);
    }
  });

  afterEach(() => {
    fs.rmSync(context, { recursive: true, force: true });
  });

  /**
   * @param {EXPECTED_ANY} config webpack configuration
   * @param {EXPECTED_ANY=} hot resolved hot options
   * @returns {EXPECTED_ANY} a compiler writing to memory, with the client injected
   */
  function create(config, hot = HOT) {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context,
      target: "web",
      output: { path: path.join(context, "dist") },
      infrastructureLogging: { level: "none" },
      stats: "none",
      ...config,
    });

    compiler.outputFileSystem = createFsFromVolume(new Volume());

    if (legacy) {
      compiler.webpack = new Proxy(compiler.webpack, {
        get: (target, key) =>
          key === "RuntimeEntryPlugin" ? undefined : target[key],
      });
    }

    injectHotClient([compiler], hot, logger);

    return compiler;
  }

  /**
   * @param {EXPECTED_ANY} compilation compilation
   * @returns {Record<string, number>} how many clients each entry point holds
   */
  function clients(compilation) {
    /** @type {Record<string, number>} */
    const found = {};

    for (const [name, entrypoint] of compilation.entrypoints) {
      found[name] = 0;

      for (const chunk of entrypoint.chunks) {
        for (const module of compilation.chunkGraph.getChunkModulesIterable(
          chunk,
        )) {
          if (module.resource && module.resource.split("?", 1)[0] === CLIENT) {
            found[name] += 1;
          }
        }
      }
    }

    return found;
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

  it("gives every entry point an entry function returns one client", async () => {
    const compilation = await build(
      create({ entry: async () => ({ a: "./a.js", b: "./b.js" }) }),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 1 });
  });

  it("builds the client in a build with no entry point", async () => {
    const compilation = await build(create({ entry: {} }));

    expect(compilation.errors).toStrictEqual([]);
    expect(
      [...compilation.modules].some(
        (module) =>
          module.resource && module.resource.split("?", 1)[0] === CLIENT,
      ),
    ).toBe(true);
  });

  it("sees the client through an alias", async () => {
    const compilation = await build(
      create({
        entry: ["hmr-client", "./a.js"],
        resolve: { alias: { "hmr-client": CLIENT } },
      }),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ main: 1 });
  });

  it("adds it only to the entry points without one", async () => {
    const compilation = await build(
      create({
        entry: { a: [CLIENT, "./a.js"], b: "./b.js" },
      }),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 1 });
  });

  it("gives the client to an entry point another depends on, not to that one", async () => {
    const compilation = await build(
      create({
        entry: { a: "./a.js", b: { import: "./b.js", dependOn: "a" } },
      }),
    );

    // `b` runs in the runtime `a` holds, and with it `a`'s client.
    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 0 });
  });

  it("adds it only to the entry points 'hot.entries' lists", async () => {
    const compilation = await build(
      create(
        { entry: { a: "./a.js", b: "./b.js" } },
        { ...HOT, entries: ["a"] },
      ),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 0 });
  });

  it("adds it only to the entry points 'hot.entries' accepts", async () => {
    /** @type {string[]} */
    const asked = [];
    const compilation = await build(
      create(
        { entry: async () => ({ a: "./a.js", b: "./b.js" }) },
        {
          ...HOT,
          entries: (name) => {
            asked.push(name);

            return name !== "b";
          },
        },
      ),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 0 });
    expect(asked.toSorted()).toStrictEqual(["a", "b"]);
  });

  it("shares no client chunk with an entry point 'hot.entries' leaves out", async () => {
    const compilation = await build(
      create(
        {
          entry: { a: "./a.js", sw: "./b.js" },
          optimization: { splitChunks: { chunks: "all", minSize: 0 } },
        },
        { ...HOT, entries: (name) => name !== "sw" },
      ),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, sw: 0 });
    expect(compilation.entrypoints.get("sw").chunks).toHaveLength(1);
  });

  it("leaves alone an entry point 'hot.entries' leaves out that has its own client", async () => {
    const compilation = await build(
      create(
        { entry: { a: "./a.js", b: [CLIENT, "./b.js"] } },
        { ...HOT, entries: ["a"] },
      ),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 1, b: 1 });
  });

  it("adds none when 'hot.entries' leaves every entry point out", async () => {
    const compilation = await build(
      create({ entry: { a: "./a.js", b: "./b.js" } }, { ...HOT, entries: [] }),
    );

    expect(compilation.errors).toStrictEqual([]);
    expect(clients(compilation)).toStrictEqual({ a: 0, b: 0 });
  });

  it("gives the scripts of an HTML entry point the client, not the page", async () => {
    fs.writeFileSync(
      path.join(context, "index.html"),
      '<!doctype html><html><body><script src="./a.js"></script></body></html>',
    );

    const compilation = await build(create({ entry: "./index.html" }));
    const found = clients(compilation);

    expect(compilation.errors).toStrictEqual([]);
    expect(found.main).toBe(0);
    expect(Object.values(found).filter((count) => count === 1)).toHaveLength(1);
  });

  it("builds a page `output.html` makes, with the client in its script", async () => {
    const compilation = await build(
      create({
        entry: { main: "./a.js" },
        output: { path: path.join(context, "dist"), html: true },
      }),
    );
    const found = clients(compilation);

    expect(compilation.errors).toStrictEqual([]);
    expect(compilation.getAsset("main.html")).toBeDefined();
    expect(found.main).toBe(0);
    expect(Object.values(found).filter((count) => count === 1)).toHaveLength(1);
  });

  it("gives the scripts of an HTML entry point 'hot.entries' names the client", async () => {
    fs.writeFileSync(
      path.join(context, "index.html"),
      '<!doctype html><html><body><script src="./a.js"></script></body></html>',
    );

    const compilation = await build(
      create(
        { entry: { main: "./index.html", b: "./b.js" } },
        { ...HOT, entries: ["main"] },
      ),
    );
    const found = clients(compilation);

    expect(compilation.errors).toStrictEqual([]);
    expect(found.main).toBe(0);
    expect(found.b).toBe(0);
    expect(
      Object.entries(found).filter(
        ([name, count]) => name !== "main" && name !== "b" && count === 1,
      ),
    ).toHaveLength(1);
  });

  it("runs an added client before the entry point's own modules", async () => {
    fs.writeFileSync(
      path.join(context, "b.js"),
      'globalThis.order = (globalThis.order || []).concat("b"); export const api = "b";',
    );

    const compilation = await build(
      create({
        entry: async () => ({ a: [CLIENT, "./a.js"], b: "./b.js" }),
        output: {
          path: path.join(context, "dist"),
          library: { type: "commonjs2" },
        },
      }),
    );

    expect(clients(compilation)).toStrictEqual({ a: 1, b: 1 });

    const { chunkGraph } = compilation;
    const [chunk] = compilation.entrypoints.get("b").chunks;
    const order = [...chunkGraph.getChunkEntryModulesIterable(chunk)].map(
      (module) => path.basename(module.resource.split("?", 1)[0]),
    );

    // The library's exports come from the last entry module.
    expect(order).toStrictEqual(["index.js", "b.js"]);
  });

  it("adds none when a plugin gives every entry point the client", async () => {
    const compilation = await build(
      create({
        entry: { a: "./a.js", b: "./b.js" },
        plugins: [
          new webpack.EntryPlugin(context, CLIENT, { name: undefined }),
        ],
      }),
    );

    expect(clients(compilation)).toStrictEqual({ a: 1, b: 1 });
  });

  it("reports a client that cannot be added as a build error", async () => {
    const compiler = create({
      entry: "./a.js",
      resolve: { alias: { [CLIENT]: path.join(context, "missing.js") } },
    });

    const compilation = await build(compiler);

    expect(
      compilation.errors.map((/** @type {Error} */ error) => error.message),
    ).toStrictEqual([expect.stringMatching(/Can't resolve/)]);
  });

  it("stops a build that bails when the client cannot be added", async () => {
    const compiler = create({
      bail: true,
      entry: "./a.js",
      resolve: { alias: { [CLIENT]: path.join(context, "missing.js") } },
    });

    await expect(build(compiler)).rejects.toThrow(/Can't resolve/);
  });

  it("leaves a child compiler's compilation alone", async () => {
    // As html-webpack-plugin compiles its template: not a page.
    const childPlugin = {
      /**
       * @param {EXPECTED_ANY} compiler compiler
       */
      apply(compiler) {
        compiler.hooks.make.tapAsync(
          "test",
          (/** @type {EXPECTED_ANY} */ compilation, callback) => {
            compilation
              .createChildCompiler("child", { filename: "child.js" }, [
                new webpack.EntryPlugin(context, "./child.js", {
                  name: "child",
                }),
              ])
              .runAsChild((/** @type {Error | null} */ error) =>
                callback(error),
              );
          },
        );
      },
    };
    const compilation = await build(
      create({ entry: "./a.js", plugins: [childPlugin] }),
    );

    expect(clients(compilation)).toStrictEqual({ main: 1 });
    expect(compilation.children).toHaveLength(1);
    expect(clients(compilation.children[0])).toStrictEqual({ child: 0 });
  });

  it("keeps one client per entry point across rebuilds", async () => {
    const compiler = create({ entry: "./a.js" });
    /** @type {Record<string, number>[]} */
    const seen = [];

    await new Promise((resolve, reject) => {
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

          seen.push(clients(stats.compilation));

          if (seen.length < 3) {
            // Past the watcher's start, so the change is seen as one; skipped
            // once the test is over and its directory gone.
            setTimeout(() => {
              if (fs.existsSync(context)) {
                fs.writeFileSync(
                  path.join(context, "a.js"),
                  `console.log(${seen.length});`,
                );
              }
            }, 300);
          } else {
            watching.close(resolve);
          }
        },
      );
    });

    expect(seen).toStrictEqual([{ main: 1 }, { main: 1 }, { main: 1 }]);
  });
});
