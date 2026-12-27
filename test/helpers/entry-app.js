const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const express = require("express");
const webpack = require("webpack");

const middleware = require("../../src");

/**
 * A real build of whatever entry points a test names — pages, stylesheets,
 * scripts, depending on one another — served by the middleware with `hot` and
 * nothing else: no client entry, no `HotModuleReplacementPlugin`. The pages
 * are the ones the build emits, served from `/`, and `scriptsOf` ones written
 * by hand, as html-webpack-plugin writes them: each loads an entry point's
 * files, those of the entry points it depends on first.
 * @param {{ files: Record<string, string>, config: EXPECTED_ANY, scriptsOf?: string[] }} options source files, the webpack configuration to build them with, and the entry points to write a page for
 * @returns {Promise<EXPECTED_ANY>} handles for the running app
 */
async function createEntryApp({ files, config, scriptsOf = [] }) {
  const dir = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "wdm-e2e-entry-"),
  );

  for (const [relative, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, relative), content);
  }

  const compiler = webpack({
    mode: "development",
    devtool: false,
    context: dir,
    target: "web",
    infrastructureLogging: { level: "none" },
    stats: "none",
    experiments: { css: true, html: true },
    // Polling keeps rebuild detection deterministic across filesystems.
    watchOptions: { aggregateTimeout: 50, poll: 100 },
    ...config,
    output: { path: path.join(dir, "dist"), publicPath: "/", ...config.output },
  });

  /** @type {((stats: EXPECTED_ANY) => void)[]} */
  const buildWaiters = [];

  compiler.hooks.done.tap("wdm-e2e", (stats) => {
    for (const waiter of buildWaiters.splice(0)) {
      waiter(stats);
    }
  });

  const instance = middleware(compiler, { hot: true });
  const app = express();

  /**
   * @param {EXPECTED_ANY} entrypoint entry point
   * @param {Set<EXPECTED_ANY>} seen entry points already listed
   * @returns {string[]} its files, after those of the ones it depends on
   */
  const filesOf = (entrypoint, seen = new Set()) => {
    if (seen.has(entrypoint)) {
      return [];
    }

    seen.add(entrypoint);

    return [
      ...entrypoint.getParents().flatMap((parent) => filesOf(parent, seen)),
      ...entrypoint.getFiles(),
    ];
  };

  for (const name of scriptsOf) {
    app.get(`/${name}.html`, (_req, res) => {
      const { compilation } = instance.context.stats;
      const files = [
        ...new Set(filesOf(compilation.entrypoints.get(name))),
      ].filter((file) => !file.includes(".hot-update."));
      const links = files
        .filter((file) => file.endsWith(".css"))
        .map((file) => `<link rel="stylesheet" href="/${file}">`)
        .join("");
      const scripts = files
        .filter((file) => /\.m?js$/.test(file))
        .map((file) => `<script src="/${file}"></script>`)
        .join("");

      res.setHeader("Content-Type", "text/html");
      res.end(
        `<!doctype html><html><head><title>${name}</title>${links}</head><body><div id="app"></div>${scripts}</body></html>`,
      );
    });
  }

  app.use(instance);

  /** @type {EXPECTED_ANY} */
  let server;

  try {
    server = await new Promise((resolve, reject) => {
      const created = app.listen(0);

      created.once("listening", () => resolve(created));
      created.once("error", reject);
    });
  } catch (error) {
    // Nothing gets the handle to close, so stop the watcher here.
    await new Promise((resolve) => {
      instance.close(resolve);
    });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });

    throw error;
  }

  await new Promise((resolve) => {
    instance.waitUntilValid(resolve);
  });

  const { port } = server.address();

  return {
    instance,

    /**
     * @param {string} file an emitted file
     * @returns {string} where it is served
     */
    url(file) {
      return `http://127.0.0.1:${port}/${file}`;
    },

    /**
     * Rewrite a source file; the watcher picks it up and rebuilds.
     * @param {string} relative file name relative to the fixture dir
     * @param {string} content new content
     */
    edit(relative, content) {
      fs.writeFileSync(path.join(dir, relative), content);
    },

    /**
     * @returns {Promise<EXPECTED_ANY>} resolves with the stats of the next completed build
     */
    nextBuild() {
      return new Promise((resolve) => {
        buildWaiters.push(resolve);
      });
    },

    /**
     * @returns {Promise<void>} resolved when everything is torn down
     */
    async close() {
      await new Promise((resolve) => {
        instance.close(resolve);
      });
      await new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      });
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

module.exports = createEntryApp;
