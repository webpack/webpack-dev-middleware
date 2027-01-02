import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import collectConsole from "../helpers/console-collector";
import { acceptedApp, closeE2e, waitForAppText } from "../helpers/e2e";
import createHotApp from "../helpers/hot-app";
import runBrowser from "../helpers/run-browser";

// Long enough for a build to finish and a reload to have happened, so a page
// that is still showing the old code is one that was left alone rather than
// one that has not caught up yet.
const SETTLE = 4000;

/**
 * @param {import("puppeteer").Page} page page
 * @returns {Promise<void>} resolved when set
 */
async function plantReloadMarker(page) {
  await page.evaluate(() => {
    globalThis.__notReloaded = true;
  });
}

/**
 * @param {import("puppeteer").Page} page page
 * @returns {Promise<boolean | undefined>} marker value (undefined after a reload)
 */
function readReloadMarker(page) {
  return page.evaluate(() => globalThis.__notReloaded);
}

/**
 * @param {import("puppeteer").Page} page page
 * @returns {Promise<string>} what the app is currently rendering
 */
function appText(page) {
  return page.evaluate(() => document.getElementById("app").textContent);
}

/**
 * @returns {Promise<void>} resolved once a build and a reload would have run
 */
function settle() {
  return new Promise((resolve) => {
    setTimeout(resolve, SETTLE);
  });
}

// Without Hot Module Replacement a rebuild can only reach the page by loading
// it again. These run with no `HotModuleReplacementPlugin` at all, so nothing
// here can be HMR quietly doing the work.
describe("live reload (browser)", () => {
  let app;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app } = await closeE2e(browser, app));
  });

  it("reloads the page on a build when hot is off", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // The marker is gone, so the new code arrived by loading the page again
    // rather than through an update.
    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  it("leaves the page alone when live reload is off as well", async () => {
    app = await createHotApp({
      query: "?apply=nothing",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("ignores a value that is not one of the modes", async () => {
    // `live-reload` was a second spelling of an option this replaced. It is
    // not one of the four modes, so it is ignored and the default stands —
    // the failure a typo gets, which is what any other unrecognised value
    // gets too. `hmr` being the default, the update is applied in place and
    // the page is not loaded again.
    app = await createHotApp({
      query: "?apply=live-reload",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // Still there: nothing reloaded the page out from under it.
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("does not reload for a build that changed nothing", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    // Rebuilds without touching a file: the bundle's hash is unchanged, so
    // this is a `sync`, which reports what the page is already running.
    await new Promise((resolve) => {
      app.instance.invalidate(resolve);
    });
    await settle();

    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("lets one page opt out through its own url", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(
      `${app.url}?webpack-dev-middleware-apply=nothing`.replace(/\/\?/, "/?"),
    );
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    // Everything else still reloads; this tab asked not to.
    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  // A page can ask for `hmr` where the project's own mode was one that leaves
  // the runtime out of the bundle. Nothing can be applied in place there, and
  // `hmr` is the mode that loads the page when that is so.
  it("reloads a page that asked for hmr where the bundle has no runtime", async () => {
    app = await createHotApp({
      bare: true,
      hot: { client: { apply: "reload" } },
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?webpack-dev-middleware-apply=hmr`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  // `apply` is the only option a page's own url can set, which the README says
  // and this holds it to: a parameter naming any other one is not read, so a
  // page cannot turn off the connection, point the client somewhere else or
  // change the overlay for itself. Asserted on `connect`, where being wrong
  // would be a page that quietly stops receiving builds.
  it("reads no option but `apply` off the page's url", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?webpack-dev-middleware-connect=false`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // Connected regardless of what the url asked for, so the build arrived —
    // and as a reload, which is what `apply` is set to.
    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  // `?<prefix>-hot=false` and `?<prefix>-live-reload=false` are what a page's
  // url used to say before `apply` replaced the booleans they stood for, and
  // they still narrow whatever mode the project is in.
  it("turns hot module replacement off for a page that asks, keeping the reload", async () => {
    app = await createHotApp({
      query: "?apply=hmr",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?webpack-dev-middleware-hot=false`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // Not applied in place, which would have left the marker: the page was
    // reloaded, the half of `hmr` that stays.
    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  it("turns the reload off for a page that asks", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?webpack-dev-middleware-live-reload=false`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    // Every other page reloads in this mode; this one asked it not to.
    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("does nothing for a page that turns both off", async () => {
    app = await createHotApp({
      query: "?apply=hmr",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(
      `${app.url}?webpack-dev-middleware-hot=false&webpack-dev-middleware-live-reload=false`,
    );
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("lets `apply` in the url win over the two it replaced", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(
      `${app.url}?webpack-dev-middleware-apply=reload&webpack-dev-middleware-live-reload=false`,
    );
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  it("reads the parameter, not the text of the url", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    // Both halves of the url say the words without saying the thing: the
    // first carries them inside another parameter's value, and the second is
    // the parameter but with a value that only begins with a mode's name.
    await page.goto(
      `${app.url}?note=webpack-dev-middleware-apply=nothing&webpack-dev-middleware-apply=nothingness`,
    );
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // Neither turned anything off, so the page reloaded as it should.
    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  it("reads a page url without writing a property named by it", async () => {
    app = await createHotApp({
      query: "?apply=reload",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    // A setter on `Object.prototype`, in place before the client runs, sees a
    // property written on any plain object under a name nothing has: had the
    // client written one named after each of the page's parameters, the
    // `probe` parameter would land here.
    await page.evaluateOnNewDocument(() => {
      /** @type {string[]} */
      const written = [];

      Object.defineProperty(globalThis, "probeWrites", { value: written });
      // eslint-disable-next-line no-extend-native
      Object.defineProperty(Object.prototype, "webpackDevMiddlewareProbe", {
        get() {
          return undefined;
        },
        set(value) {
          written.push(value);
        },
        configurable: true,
      });
    });
    await page.goto(
      `${app.url}?__proto__=x&constructor=y&webpackDevMiddlewareProbe=z&webpack-dev-middleware-apply=nothing`,
    );
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    assert.deepStrictEqual(
      await page.evaluate(() => globalThis.probeWrites),
      [],
    );
    // And the opt-out among them is still read.
    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("matches a prefix with capitals in it", async () => {
    app = await createHotApp({
      query: "?apply=reload&pageParamPrefix=MyServer",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?MyServer-apply=nothing`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("turns a page's hot updates into a reload through its own url", async () => {
    // The plugin is there and the client would hot update, but this page said
    // not to — so the build reaches it the only other way.
    app = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?webpack-dev-middleware-apply=reload`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await readReloadMarker(page), undefined);
  });

  it("names those url parameters after whoever is serving", async () => {
    app = await createHotApp({
      query: "?apply=reload&pageParamPrefix=my-server",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${app.url}?my-server-apply=nothing`);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("reloads the page when a file copied to the output changes", async () => {
    app = await createHotApp({
      code: acceptedApp("v1"),
      files: { "notes.txt": "v1" },
      copy: ["notes.txt"],
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    // No module changes, so there is no update to apply, and the hash can
    // stay as it was.
    app.editFile("notes.txt", "v2");

    await page.waitForFunction(() => globalThis.__notReloaded === undefined, {
      polling: 100,
      timeout: 30000,
    });

    assert.ok(
      console_.messages
        .join("\n")
        .includes('"notes.txt" changed. Reloading...'),
    );
  });

  it("reloads once for a copied file, not again once the page reconnects", async () => {
    app = await createHotApp({
      code: acceptedApp("v1"),
      files: { "notes.txt": "v1" },
      copy: ["notes.txt"],
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);
    let loads = 0;

    page.on("load", () => {
      loads += 1;
    });

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    const before = loads;

    app.editFile("notes.txt", "v2");

    await page.waitForFunction(() => globalThis.__notReloaded === undefined, {
      polling: 100,
      timeout: 30000,
    });
    await waitForAppText(page, "v1");
    // The page is told of the file once, by the build that changed it: once
    // it reconnects, it only catches up, and stays.
    await settle();
    await plantReloadMarker(page);
    await settle();

    assert.strictEqual(await readReloadMarker(page), true);
    assert.strictEqual(loads - before, 1);
  });

  it("leaves the page alone for a copied file when `copied` is `false`", async () => {
    app = await createHotApp({
      query: "?copied=false",
      code: acceptedApp("v1"),
      files: { "notes.txt": "v1" },
      copy: ["notes.txt"],
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    app.editFile("notes.txt", "v2");
    await console_.waitFor("rebuilt in");
    await settle();

    assert.strictEqual(await readReloadMarker(page), true);
    assert.ok(!console_.messages.join("\n").includes("changed. Reloading"));
  });

  it("only says a copied file changed to a page that never reloads", async () => {
    app = await createHotApp({
      query: "?apply=hmr-only",
      code: acceptedApp("v1"),
      files: { "notes.txt": "v1" },
      copy: ["notes.txt"],
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    app.editFile("notes.txt", "v2");
    await console_.waitFor("which no update can apply");

    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("reloads when the server asks, whatever the build settings say", async () => {
    app = await createHotApp({
      // Neither mechanism would reload this page on a build.
      query: "?apply=nothing",
      hmrPlugin: false,
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    // What a server watching files of its own would publish — nothing here
    // came from a compilation — through the public method it has for it.
    app.instance.publish({
      action: "reload",
      file: "static/index.html",
    });

    await page.waitForFunction(() => globalThis.__notReloaded === undefined, {
      polling: 100,
      timeout: 30000,
    });

    assert.ok(
      console_.messages
        .join("\n")
        .includes('"static/index.html" changed. Reloading...'),
    );
  });
});

// The six names `apply` and `connect` replaced still work, and are folded into
// them, until the next major release. Driven through the real client in a
// browser, since the folding happens where the query is read.
describe("the deprecated browser options (browser)", () => {
  let app;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app } = await closeE2e(browser, app));
  });

  it("takes `hot=false` as asking for a reload", async () => {
    // `hot: false` left `liveReload` on, so a build reached the page by
    // loading it again — `apply: "reload"` by another name.
    app = await createHotApp({ query: "?hot=false", code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // Gone, so the page was loaded again rather than updated in place.
    assert.strictEqual(await readReloadMarker(page), undefined);
    // webpack-dev-server's spelling, which this client never offered under
    // its own name, so there is nothing to warn about.
    assert.ok(!console_.messages.join("\n").includes("deprecated"));
  });

  it("takes `hot=false&liveReload=false` as asking for nothing", async () => {
    app = await createHotApp({
      query: "?hot=false&liveReload=false",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await settle();

    // Neither applied nor reloaded.
    assert.strictEqual(await appText(page), "v1");
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("lets `apply` win when both spellings are given", async () => {
    // The other way round, a migration that sets the new name and leaves the
    // old one behind would silently not apply.
    app = await createHotApp({
      query: "?hot=false&apply=hmr",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    // `apply: "hmr"` updated in place, so the marker survived.
    assert.strictEqual(await readReloadMarker(page), true);
  });

  it("takes `autoConnect=false` as not connecting", async () => {
    app = await createHotApp({
      query: "?autoConnect=false",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");

    assert.ok(!console_.messages.join("\n").includes("connected"));
    assert.ok(console_.messages.join("\n").includes("deprecated"));
  });

  it("says which deprecated names it found", async () => {
    app = await createHotApp({
      query: "?reload=true&timeout=5000&reconnect=3",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("deprecated");

    const said = console_.messages.find((text) => text.includes("deprecated"));

    assert.ok(said.includes("reload, timeout are deprecated"));
    // webpack-dev-server's spelling, read as it always was.
    assert.ok(!said.includes("reconnect"));
    assert.ok(said.includes("'apply' and 'connect'"));
  });

  it("reads webpack-dev-server's own spelling without a warning", async () => {
    // What webpack's guide shows for wiring that server's client by hand.
    app = await createHotApp({
      query: "?hot=true&live-reload=true&reconnect=10",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(app.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");
    await plantReloadMarker(page);

    app.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await readReloadMarker(page), true);
    assert.ok(!console_.messages.join("\n").includes("deprecated"));
  });
});
