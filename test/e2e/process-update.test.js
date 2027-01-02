import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import collectConsole, { normalizeConsole } from "../helpers/console-collector";
import { acceptedApp, closeE2e, waitForAppText } from "../helpers/e2e";
import createHotApp from "../helpers/hot-app";
import runBrowser from "../helpers/run-browser";

/**
 * The app accepts ./dep with a handler that throws — the error path HMR
 * cannot recover from in place.
 * @returns {string} app source
 */
function throwingAcceptApp() {
  return `
    require("./dep");
    document.getElementById("app").textContent = "v1";
    if (module.hot) {
      module.hot.accept("./dep.js", () => {
        throw new Error("accept boom");
      });
    }
  `;
}

describe("update processing (browser)", () => {
  let app;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app } = await closeE2e(browser, app));
  });

  it("reports an update to a declined module and reloads", async () => {
    app = await createHotApp({
      code: `
        require("./dep");
        document.getElementById("app").textContent = "v1";
        if (module.hot) {
          module.hot.accept();
        }
      `,
      // The dependency refuses updates, so its change is declined rather than
      // applied or bubbled to an accept handler.
      files: { "dep.js": "module.hot.decline();\nmodule.exports = 1;" },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    // The fixture renders "v1" again after a reload, so the text alone cannot
    // tell a surviving page from a reloaded one; this marker can.
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    // A declined update cannot be applied, so the client falls back to a full
    // reload. Awaited rather than polled: the navigation destroys the context
    // an evaluate() would run in.
    const navigated = page.waitForNavigation({ timeout: 30000 });

    app.editFile("dep.js", "module.hot.decline();\nmodule.exports = 2;");
    await console_.waitFor("Ignored an update to declined module");
    await navigated;
    await waitForAppText(page, "v1");

    assert.strictEqual(
      console_.messages.filter((text) =>
        text.includes("Ignored an update to declined module"),
      ).length,
      1,
    );
    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      undefined,
    );
  });

  it("reloads when an accept handler throws during apply", async () => {
    app = await createHotApp({
      code: throwingAcceptApp(),
      files: { "dep.js": "module.exports = 1;" },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    app.editFile("dep.js", "module.exports = 2;");

    // The failed apply falls back to a full reload: the marker is wiped.
    await page.waitForFunction(() => globalThis.__notReloaded === undefined, {
      timeout: 30000,
      polling: 100,
    });
    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      undefined,
    );
  });

  it("hot-updates the fix after a build error instead of reloading", async () => {
    app = await createHotApp({
      code: `
        const render = () => {
          document.getElementById("app").textContent = require("./dep");
        };
        render();
        if (module.hot) {
          module.hot.accept("./dep.js", render);
        }
      `,
      files: { "dep.js": 'module.exports = "v1";' },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    // The broken build still emits an update; the client skips it while the
    // build has errors and applies it, then the fix, once the build is clean.
    app.editFile("dep.js", 'module.exports = "oops');
    await console_.waitFor("errors");
    app.editFile("dep.js", 'module.exports = "v2";');
    await waitForAppText(page, "v2");

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
  });

  it("reloads when the check after a throwing accept handler fails", async () => {
    let manifests = 0;
    let chunks = 0;
    app = await createHotApp({
      code: throwingAcceptApp(),
      files: { "dep.js": "module.exports = 1;" },
      setup: (server) => {
        // The second check finds a manifest whose update chunk is missing.
        server.get(/\.hot-update\.json$/, (_req, res, next) => {
          manifests += 1;
          if (manifests === 1) return next();
          res.json({ c: ["main"], r: [], m: [] });
        });
        // A newer build is announced while the first update downloads, so
        // the client checks again instead of reloading for the thrown error.
        server.get(/\.hot-update\.js$/, (_req, res, next) => {
          chunks += 1;
          if (chunks > 1) return res.status(404).end();
          app.instance.context.hot.publish({
            action: "built",
            name: "",
            time: 1,
            hash: "0000000000000000",
            errors: [],
            warnings: [],
          });
          setTimeout(next, 1000);
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });
    const navigated = page.waitForNavigation({ timeout: 30000 });

    app.editFile("dep.js", "module.exports = 2;");
    await console_.waitFor("Update check failed");
    await navigated;

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      undefined,
    );
  });

  it("reloads when the newer update leaves a thrown accept handler unfixed", async () => {
    let chunks = 0;
    app = await createHotApp({
      code: `
        require("./dep");
        require("./other");
        document.getElementById("app").textContent = "v1";
        if (module.hot) {
          module.hot.accept("./dep.js", () => {
            throw new Error("accept boom");
          });
          module.hot.accept("./other.js", () => {});
        }
      `,
      files: {
        "dep.js": "module.exports = 1;",
        "other.js": "module.exports = 1;",
      },
      setup: (server) => {
        // While the update to dep.js downloads, a build that changes only
        // other.js lands, so applying it never re-runs the throwing handler.
        server.get(/\.hot-update\.js$/, (_req, _res, next) => {
          chunks += 1;
          if (chunks > 1) return next();
          const built = app.nextBuild();
          app.editFile("other.js", "module.exports = 2;");
          built.then(() => setTimeout(next, 1000));
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });
    const navigated = page.waitForNavigation({ timeout: 30000 });

    app.editFile("dep.js", "module.exports = 2;");
    await navigated;

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      undefined,
    );
  });

  it("hot-updates when the newer update replaces the module whose accept handler threw", async () => {
    let chunks = 0;
    /**
     * @param {string} text text the parent renders
     * @param {string} handler body of its accept handler for ./dep.js
     * @returns {string} source of a self-accepting parent
     */
    const parent = (text, handler) => `
      require("./dep");
      document.getElementById("app").textContent = "${text}";
      module.hot.accept();
      module.hot.accept("./dep.js", () => { ${handler} });
    `;
    app = await createHotApp({
      code: 'require("./parent");',
      files: {
        "dep.js": "module.exports = 1;",
        "parent.js": parent("v1", 'throw new Error("accept boom");'),
      },
      setup: (server) => {
        // While the update to dep.js downloads, a build lands that replaces
        // the parent, and with it the accept handler that is about to throw.
        server.get(/\.hot-update\.js$/, (_req, _res, next) => {
          chunks += 1;
          if (chunks > 1) return next();
          const built = app.nextBuild();
          app.editFile("parent.js", parent("v2", ""));
          built.then(() => setTimeout(next, 1000));
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    app.editFile("dep.js", "module.exports = 2;");
    await console_.waitFor("accept-errored");
    await waitForAppText(page, "v2");
    await console_.waitFor("App is up to date");

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
  });

  it("stays on the broken state when apply is hmr-only and an accept handler throws", async (t) => {
    app = await createHotApp({
      query: "?apply=hmr-only",
      code: throwingAcceptApp(),
      files: { "dep.js": "module.exports = 1;" },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    app.editFile("dep.js", "module.exports = 2;");
    await console_.waitFor("Ignored an error while updating");

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
    t.assert.snapshot(normalizeConsole(console_.messages));
  });

  it("reloads when the announced update cannot be found", async () => {
    app = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    // A build the server never produced: the real runtime fetches the
    // hot-update manifest, gets a 404, and falls back to a reload.
    app.instance.context.hot.publish({
      action: "built",
      name: "",
      time: 1,
      hash: "0000000000000000",
      errors: [],
      warnings: [],
    });

    await page.waitForFunction(() => globalThis.__notReloaded === undefined, {
      timeout: 30000,
      polling: 100,
    });
    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      undefined,
    );
  });

  it("ignores sibling bundles once the own compilation is identified", async (t) => {
    app = await createHotApp({
      // __webpack_hash__ only exists inside the bundle — expose a getter.
      code: `
        globalThis.getHash = () => __webpack_hash__;
        document.getElementById("app").textContent = "v1";
        if (module.hot) {
          module.hot.accept();
        }
      `,
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    const currentHash = await page.evaluate(() => globalThis.getHash());

    // The own sync locks the name…
    app.instance.context.hot.publish({
      action: "sync",
      name: "app",
      time: 1,
      hash: currentHash,
      errors: [],
      warnings: [],
    });
    // …so a sibling's impossible hash is ignored instead of checked.
    app.instance.context.hot.publish({
      action: "built",
      name: "admin",
      time: 1,
      hash: "0000000000000000",
      errors: [],
      warnings: [],
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
    t.assert.snapshot(normalizeConsole(console_.messages));
  });

  it("ignores a sibling's failed catch-up once the own sync locks the name", async (t) => {
    app = await createHotApp({
      code: `
        globalThis.getHash = () => __webpack_hash__;
        document.getElementById("app").textContent = "v1";
        if (module.hot) {
          module.hot.accept();
        }
      `,
      // The sibling's manifest lookup is held open long enough for the own
      // sync to lock the compilation name first.
      setup: (server) => {
        server.get(/\.hot-update\.json$/, (_req, res) => {
          setTimeout(() => {
            res.status(404).end();
          }, 300);
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    const currentHash = await page.evaluate(() => globalThis.getHash());

    // Connect-time catch-up: the sibling arrives first and starts a check
    // against a manifest that was never emitted…
    app.instance.context.hot.publish({
      action: "sync",
      name: "admin",
      time: 1,
      hash: "0000000000000000",
      errors: [],
      warnings: [],
    });
    // …and the own sync locks the name before that check resolves.
    app.instance.context.hot.publish({
      action: "sync",
      name: "app",
      time: 1,
      hash: currentHash,
      errors: [],
      warnings: [],
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 1500);
    });

    // The failed sibling check is discarded instead of reloading.
    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
    t.assert.snapshot(normalizeConsole(console_.messages));
  });

  it("logs a failed check without reloading when the update chunk is missing", async () => {
    app = await createHotApp({
      code: acceptedApp("v1"),
      // A manifest pointing at an update chunk nobody can serve: the real
      // runtime rejects with a ChunkLoadError but never reaches a failure
      // status, so the client logs and stays put.
      setup: (server) => {
        server.get(/\.hot-update\.json$/, (_req, res) => {
          res.json({ c: ["main"], r: [], m: [] });
        });
        server.get(/\.hot-update\.js$/, (_req, res) => {
          res.status(404).end();
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    app.instance.context.hot.publish({
      action: "built",
      name: "",
      time: 1,
      hash: "0000000000000000",
      errors: [],
      warnings: [],
    });

    await console_.waitFor("Update check failed");

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
  });

  it("logs the disabled HMR runtime once and never reloads", async (t) => {
    app = await createHotApp({
      code: 'document.getElementById("app").textContent = "v1";',
      hmrPlugin: false,
      // `hot` applies the plugin itself now, so the only way to reach a
      // compilation without a hot runtime is to turn that off.
      hot: { inject: "none" },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await page.evaluate(() => {
      globalThis.__notReloaded = true;
    });

    app.instance.context.hot.publish({
      action: "built",
      name: "",
      time: 1,
      hash: "aaaa",
      errors: [],
      warnings: [],
    });
    await console_.waitFor("Hot Module Replacement is disabled");
    app.instance.context.hot.publish({
      action: "built",
      name: "",
      time: 1,
      hash: "bbbb",
      errors: [],
      warnings: [],
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(
      await page.evaluate(() => globalThis.__notReloaded),
      true,
    );
    t.assert.snapshot(normalizeConsole(console_.messages));
  });
});
