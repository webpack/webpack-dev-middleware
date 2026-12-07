import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import express from "express";
import webpack from "webpack";

import middleware from "../../src";
import runBrowser from "../helpers/run-browser";

jest.setTimeout(400000);

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

// The hook a worker's client is injected through. Releases before it have no
// way to reach a worker from the page's configuration, so there is nothing to
// test against them.
const hasWorkerHook = Boolean(
  /** @type {EXPECTED_ANY} */ (webpack.dependencies).WorkerAndWorkletPlugin,
);

/**
 * @param {string} text what this version of the module exports
 * @returns {string} source of the module only the worker imports
 */
function message(text) {
  return `module.exports = ${JSON.stringify(text)};\n`;
}

/**
 * Build a page that starts a worker with `new Worker(new URL(...))`, and serve
 * it with nothing in the configuration but the middleware.
 * @param {{ accept?: boolean }=} options whether the worker accepts updates
 * @returns {Promise<EXPECTED_ANY>} the running app
 */
async function createApp({ accept = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wdm-worker-page-"));

  fs.writeFileSync(
    path.join(dir, "index.js"),
    `globalThis.__fromWorker = [];
    const worker = new Worker(new URL("./worker.js", import.meta.url));
    worker.addEventListener("message", (event) => {
      globalThis.__fromWorker.push(event.data);
    });
    `,
  );
  fs.writeFileSync(
    path.join(dir, "worker.js"),
    accept
      ? `self.postMessage(require("./message"));
    if (module.hot) {
      module.hot.accept("./message", () => {
        self.postMessage(require("./message"));
      });
    }
    `
      : 'self.postMessage(require("./message"));\n',
  );
  fs.writeFileSync(path.join(dir, "message.js"), message("v1"));

  const compiler = webpack({
    mode: "development",
    context: dir,
    target: "web",
    entry: "./index.js",
    output: { path: path.join(dir, "dist"), publicPath: "/" },
    infrastructureLogging: { level: "none" },
    stats: "none",
    devtool: false,
    watchOptions: { aggregateTimeout: 50, poll: 100 },
  });

  const instance = middleware(compiler, { hot: true });

  /** @type {((stats: EXPECTED_ANY) => void)[]} */
  const buildWaiters = [];

  compiler.hooks.done.tap("wdm-e2e-worker-from-page", (stats) => {
    for (const waiter of buildWaiters.splice(0)) {
      waiter(stats);
    }
  });

  const app = express();

  app.get("/", (_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<!DOCTYPE html><html><body><script src="/main.js"></script></body></html>',
    );
  });
  app.use(instance);

  const server = /** @type {EXPECTED_ANY} */ (app.listen(0));

  await new Promise((resolve) => {
    server.on("listening", resolve);
  });
  await new Promise((resolve) => {
    instance.waitUntilValid(resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}/`,

    /**
     * @param {string} text what the module exports from now on
     */
    edit(text) {
      fs.writeFileSync(path.join(dir, "message.js"), message(text));
    },

    /**
     * @returns {Promise<EXPECTED_ANY>} the stats of the next build to finish
     */
    nextBuild() {
      return new Promise((resolve) => {
        buildWaiters.push(resolve);
      });
    },

    /**
     * Wait until the watcher goes quiet, so the page does not load a bundle
     * whose update chunk a startup rebuild is about to replace.
     * @returns {Promise<void>} resolved once no build finished for a second
     */
    async settle() {
      for (;;) {
        const built = await Promise.race([
          new Promise((resolve) => {
            buildWaiters.push(() => resolve(true));
          }),
          new Promise((resolve) => {
            setTimeout(() => resolve(false), 1000);
          }),
        ]);

        if (!built) {
          return;
        }
      }
    },
    async close() {
      await new Promise((resolve) => {
        instance.close(resolve);
      });
      await new Promise((resolve) => {
        server.close(resolve);
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * @param {import("puppeteer").Page} page page
 * @param {number} count how many messages to wait for
 * @returns {Promise<string[]>} what the worker has sent
 */
async function waitForMessages(page, count) {
  try {
    await page.waitForFunction(
      (expected) => globalThis.__fromWorker.length >= expected,
      { polling: 100, timeout: 30000 },
      count,
    );
  } catch (error) {
    const sent = await page.evaluate(() => globalThis.__fromWorker);

    throw new Error(
      `Waited for ${count} message(s) from the worker and saw ${sent.length}: ${JSON.stringify(sent)}.`,
      { cause: error },
    );
  }

  return page.evaluate(() => globalThis.__fromWorker);
}

const describeWithWorkerHook = hasWorkerHook ? describe : describe.skip;

describe("a worker the page starts", () => {
  describeWithWorkerHook("with webpack's `additionalEntries` hook", () => {
    let app;
    let browser;
    let page;

    afterEach(async () => {
      if (browser) {
        await browser.close();
        browser = undefined;
      }
      if (app) {
        await app.close();
        app = undefined;
      }
    });

    it("gets a client of its own and applies an update the page does not import", async () => {
      app = await createApp();
      await app.settle();

      ({ page, browser } = await runBrowser());

      await page.goto(app.url);
      await waitForMessages(page, 1);

      const rebuilt = app.nextBuild();

      app.edit("v2");
      await rebuilt;

      // Only the worker imports the module, so only a client inside the
      // worker can apply the update; the page's own has nothing to accept.
      expect(await waitForMessages(page, 2)).toStrictEqual(["v1", "v2"]);
    });

    it("asks the page to reload when it cannot apply an update", async () => {
      app = await createApp({ accept: false });
      await app.settle();

      ({ page, browser } = await runBrowser());

      await page.goto(app.url);
      await waitForMessages(page, 1);
      // Gone once the page loads again: what tells a reload from an update.
      await page.evaluate(() => {
        globalThis.__beforeEdit = true;
      });

      const rebuilt = app.nextBuild();

      app.edit("v2");
      await rebuilt;

      // The new page has run its entry once it has the array again.
      await page.waitForFunction(
        () =>
          !globalThis.__beforeEdit && Array.isArray(globalThis.__fromWorker),
        { polling: 100, timeout: 30000 },
      );

      // A fresh page with a fresh worker, which starts on the new code.
      expect(await waitForMessages(page, 1)).toStrictEqual(["v2"]);
    });
  });
});
