import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { Volume, createFsFromVolume } from "memfs";
import webpack from "webpack";

import { injectHotClient } from "../src/utils";

const CLIENT = path.resolve(__dirname, "../client/index.js");

const HOT = { path: "/__webpack_hmr", transport: "sse" };

/** @type {Record<string, unknown>} */
const logger = { warn: () => {}, log: () => {} };

// Real builds, for what a build decides that a configuration does not say: an
// `entry` function's entries, an alias, a child compiler's compilation, a
// rebuild. `inject-client.test.js` covers the rest without building. Each runs
// through webpack's `RuntimeEntryPlugin` and as webpack before it, which the
// middleware places the client for itself.
for (const [title, legacy] of [
  ["through webpack's 'RuntimeEntryPlugin'", false],
  ["as webpack before 'RuntimeEntryPlugin'", true],
]) {
  describe(`adding the client in a build, ${title}`, () => {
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
     * @param {import("webpack").Configuration} config webpack configuration
     * @param {import("../src/hot").HotOptions=} hot resolved hot options
     * @returns {import("webpack").Compiler} a compiler writing to memory, with the client injected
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
     * @param {import("webpack").Compilation} compilation compilation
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
            if (
              module.resource &&
              module.resource.split("?", 1)[0] === CLIENT
            ) {
              found[name] += 1;
            }
          }
        }
      }

      return found;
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

    it("gives every entry point an entry function returns one client", async () => {
      const compilation = await build(
        create({ entry: async () => ({ a: "./a.js", b: "./b.js" }) }),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 1 });
    });

    it("builds the client in a build with no entry point", async () => {
      const compilation = await build(create({ entry: {} }));

      assert.deepStrictEqual(compilation.errors, []);
      assert.strictEqual(
        [...compilation.modules].some(
          (module) =>
            module.resource && module.resource.split("?", 1)[0] === CLIENT,
        ),
        true,
      );
    });

    it("sees the client through an alias", async () => {
      const compilation = await build(
        create({
          entry: ["hmr-client", "./a.js"],
          resolve: { alias: { "hmr-client": CLIENT } },
        }),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { main: 1 });
    });

    it("adds it only to the entry points without one", async () => {
      const compilation = await build(
        create({
          entry: { a: [CLIENT, "./a.js"], b: "./b.js" },
        }),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 1 });
    });

    it("gives the client to an entry point another depends on, not to that one", async () => {
      const compilation = await build(
        create({
          entry: { a: "./a.js", b: { import: "./b.js", dependOn: "a" } },
        }),
      );

      // `b` runs in the runtime `a` holds, and with it `a`'s client.
      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 0 });
    });

    it("adds it only to the entry points 'hot.entries' lists", async () => {
      const compilation = await build(
        create(
          { entry: { a: "./a.js", b: "./b.js" } },
          { ...HOT, entries: ["a"] },
        ),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 0 });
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

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 0 });
      assert.deepStrictEqual(asked.toSorted(), ["a", "b"]);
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

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, sw: 0 });
      assert.strictEqual(compilation.entrypoints.get("sw").chunks.length, 1);
    });

    it("leaves alone an entry point 'hot.entries' leaves out that has its own client", async () => {
      const compilation = await build(
        create(
          { entry: { a: "./a.js", b: [CLIENT, "./b.js"] } },
          { ...HOT, entries: ["a"] },
        ),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 1, b: 1 });
    });

    it("adds none when 'hot.entries' leaves every entry point out", async () => {
      const compilation = await build(
        create(
          { entry: { a: "./a.js", b: "./b.js" } },
          { ...HOT, entries: [] },
        ),
      );

      assert.deepStrictEqual(compilation.errors, []);
      assert.deepStrictEqual(clients(compilation), { a: 0, b: 0 });
    });

    it("gives the scripts of an HTML entry point the client, not the page", async () => {
      fs.writeFileSync(
        path.join(context, "index.html"),
        '<!doctype html><html><body><script src="./a.js"></script></body></html>',
      );

      const compilation = await build(create({ entry: "./index.html" }));
      const found = clients(compilation);

      assert.deepStrictEqual(compilation.errors, []);
      assert.strictEqual(found.main, 0);
      assert.strictEqual(
        Object.values(found).filter((count) => count === 1).length,
        1,
      );
    });

    it("builds a page `output.html` makes, with the client in its script", async () => {
      const compilation = await build(
        create({
          entry: { main: "./a.js" },
          output: { path: path.join(context, "dist"), html: true },
        }),
      );
      const found = clients(compilation);

      assert.deepStrictEqual(compilation.errors, []);
      assert.notStrictEqual(compilation.getAsset("main.html"), undefined);
      assert.strictEqual(found.main, 0);
      assert.strictEqual(
        Object.values(found).filter((count) => count === 1).length,
        1,
      );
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

      assert.deepStrictEqual(compilation.errors, []);
      assert.strictEqual(found.main, 0);
      assert.strictEqual(found.b, 0);
      assert.strictEqual(
        Object.entries(found).filter(
          ([name, count]) => name !== "main" && name !== "b" && count === 1,
        ).length,
        1,
      );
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

      assert.deepStrictEqual(clients(compilation), { a: 1, b: 1 });

      const { chunkGraph } = compilation;
      const [chunk] = compilation.entrypoints.get("b").chunks;
      const order = [...chunkGraph.getChunkEntryModulesIterable(chunk)].map(
        (module) => path.basename(module.resource.split("?", 1)[0]),
      );

      // The library's exports come from the last entry module.
      assert.deepStrictEqual(order, ["index.js", "b.js"]);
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

      assert.deepStrictEqual(clients(compilation), { a: 1, b: 1 });
    });

    it("reports a client that cannot be added as a build error", async () => {
      const compiler = create({
        entry: "./a.js",
        resolve: { alias: { [CLIENT]: path.join(context, "missing.js") } },
      });

      const compilation = await build(compiler);

      assert.strictEqual(compilation.errors.length, 1);
      assert.match(compilation.errors[0].message, /Can't resolve/);
    });

    it("stops a build that bails when the client cannot be added", async () => {
      const compiler = create({
        bail: true,
        entry: "./a.js",
        resolve: { alias: { [CLIENT]: path.join(context, "missing.js") } },
      });

      await assert.rejects(build(compiler), /Can't resolve/);
    });

    it("leaves a child compiler's compilation alone", async () => {
      // As html-webpack-plugin compiles its template: not a page.
      const childPlugin = {
        /**
         * @param {import("webpack").Compiler} compiler compiler
         */
        apply(compiler) {
          compiler.hooks.make.tapAsync(
            "test",
            (
              /** @type {import("webpack").Compilation} */ compilation,
              callback,
            ) => {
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

      assert.deepStrictEqual(clients(compilation), { main: 1 });
      assert.strictEqual(compilation.children.length, 1);
      assert.deepStrictEqual(clients(compilation.children[0]), { child: 0 });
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
            /** @type {import("webpack").Stats} */ stats,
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

      assert.deepStrictEqual(seen, [{ main: 1 }, { main: 1 }, { main: 1 }]);
    });
  });
}
