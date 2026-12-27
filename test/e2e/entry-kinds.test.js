import { closeE2e } from "../helpers/e2e";
import createEntryApp from "../helpers/entry-app";
import runBrowser from "../helpers/run-browser";
import webpackSince from "../helpers/webpack-since";

jest.setTimeout(400000);

const ENDPOINT = "/__webpack_hmr";

// Updates to a page's markup, and to the stylesheets it links, reach it only
// from webpack 5.114.0.
const describeWithPageUpdates = webpackSince("5.114.0")
  ? describe
  : describe.skip;

// A page with no script of its own loads the entry points it depends on, and
// so the client, from webpack 5.114.5.
const describeWithPageDependOn = webpackSince("5.114.5")
  ? describe
  : describe.skip;

/**
 * A script that renders `text` and takes its own updates, so a change to it
 * reaches the page without loading it again.
 * @param {string} text what it renders
 * @param {boolean=} esm written as a module script
 * @returns {string} source
 */
function script(text, esm = false) {
  const accept = esm
    ? "if (import.meta.webpackHot) import.meta.webpackHot.accept();"
    : "if (module.hot) module.hot.accept();";

  return `document.getElementById("app").textContent = ${JSON.stringify(text)};\n${accept}\n`;
}

/**
 * @param {{ title?: string, head?: string, body?: string }} parts what the page holds
 * @returns {string} page html
 */
function page({ title = "page", head = "", body = "" }) {
  return `<!doctype html><html><head><title>${title}</title>${head}</head><body><div id="app"></div>${body}</body></html>`;
}

/**
 * Counts the page's connections to the hot endpoint: one per client running.
 * @param {import("puppeteer").Page} browserPage page
 * @returns {{ count: () => number }} connections made so far
 */
function countConnections(browserPage) {
  let count = 0;

  browserPage.on("request", (request) => {
    if (new URL(request.url()).pathname === ENDPOINT) {
      count += 1;
    }
  });

  return { count: () => count };
}

/**
 * Survives an update but not a navigation.
 * @param {import("puppeteer").Page} browserPage page
 * @returns {Promise<void>} resolved when set
 */
function plantMarker(browserPage) {
  return browserPage.evaluate(() => {
    globalThis.__notReloaded = true;
  });
}

/**
 * @param {import("puppeteer").Page} browserPage page
 * @returns {Promise<boolean>} true when the page was not loaded again since the marker
 */
function notReloaded(browserPage) {
  return browserPage.evaluate(() => globalThis.__notReloaded === true);
}

/**
 * @param {import("puppeteer").Page} browserPage page
 * @param {string} text expected text of `#app`
 * @returns {Promise<void>} resolved once rendered
 */
async function waitForApp(browserPage, text) {
  await browserPage.waitForFunction(
    (expected) => document.getElementById("app")?.textContent === expected,
    { timeout: 30000 },
    text,
  );
}

/**
 * @param {import("puppeteer").Page} browserPage page
 * @param {string} color expected computed `color` of the body
 * @returns {Promise<void>} resolved once applied
 */
async function waitForColor(browserPage, color) {
  await browserPage.waitForFunction(
    (expected) => getComputedStyle(document.body).color === expected,
    { timeout: 30000 },
    color,
  );
}

/**
 * @param {import("puppeteer").Page} browserPage page
 * @param {string} title expected document title
 * @returns {Promise<void>} resolved once shown
 */
async function waitForTitle(browserPage, title) {
  await browserPage.waitForFunction(
    (expected) => document.title === expected,
    { timeout: 30000 },
    title,
  );
}

/**
 * Long enough for a client to have connected, so a second one would show.
 * @returns {Promise<void>} resolved after the wait
 */
function settle() {
  return new Promise((resolve) => {
    setTimeout(resolve, 1500);
  });
}

const RED = "rgb(255, 0, 0)";
const GREEN = "rgb(0, 128, 0)";

// Pages a dev server serves when the entry point is a page, a stylesheet, or a
// script that depends on another entry point — each with nothing but `hot` on
// the middleware. Every page should run one client, and every edit to what it
// loads should reach it.
describe("hot for each kind of entry point (browser)", () => {
  let app;
  let browser;
  let browserPage;

  afterEach(async () => {
    ({ browser, app } = await closeE2e(browser, app));
  });

  it("runs one client in each page sharing a script", async () => {
    app = await createEntryApp({
      files: {
        "one.html": page({
          title: "one",
          body: '<script src="./app.js"></script>',
        }),
        "two.html": page({
          title: "two",
          body: '<script src="./app.js"></script>',
        }),
        "app.js": script("v1"),
      },
      config: { entry: { one: "./one.html", two: "./two.html" } },
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    for (const name of ["one", "two"]) {
      const before = connections.count();

      await browserPage.goto(app.url(`${name}.html`));
      await waitForTitle(browserPage, name);
      await waitForApp(browserPage, "v1");
      await settle();

      expect(connections.count() - before).toBe(1);
    }

    await plantMarker(browserPage);
    app.edit("app.js", script("v2"));
    await waitForApp(browserPage, "v2");

    expect(await notReloaded(browserPage)).toBe(true);
  });

  it("runs one client in a page for a script depending on a stylesheet", async () => {
    app = await createEntryApp({
      files: {
        "app.js": script("v1"),
        "style.css": `body { color: ${RED}; }`,
      },
      config: {
        entry: {
          style: "./style.css",
          app: { import: "./app.js", dependOn: "style" },
        },
      },
      scriptsOf: ["app"],
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    // Rendering at all means the runtime reached the page: webpack keeps it in
    // the stylesheet's chunk, which only emits a script with the client.
    await browserPage.goto(app.url("app.html"));
    await waitForApp(browserPage, "v1");
    await waitForColor(browserPage, RED);
    await settle();

    expect(connections.count()).toBe(1);

    app.edit("style.css", `body { color: ${GREEN}; }`);
    await waitForColor(browserPage, GREEN);

    await settle();
    await plantMarker(browserPage);
    app.edit("app.js", script("v2"));
    await waitForApp(browserPage, "v2");

    expect(await notReloaded(browserPage)).toBe(true);
  });

  it("brings an update to the page `output.html` makes for a script depending on a script", async () => {
    // That page has no element to render into, so the script renders into
    // its title.
    const shared = (text) => `export const text = ${JSON.stringify(text)};\n`;

    app = await createEntryApp({
      files: {
        "shared.js": shared("v1"),
        "app.js":
          'import { text } from "./shared.js";\ndocument.title = text;\n',
      },
      config: {
        entry: {
          shared: "./shared.js",
          app: { import: "./app.js", dependOn: "shared" },
        },
        output: { html: true },
      },
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    await browserPage.goto(app.url("app.html"));
    await waitForTitle(browserPage, "v1");
    await settle();

    expect(connections.count()).toBe(1);

    app.edit("shared.js", shared("v2"));
    await waitForTitle(browserPage, "v2");
  });

  it("runs one client in a page loading a module script, and updates it", async () => {
    app = await createEntryApp({
      files: {
        "index.html": page({
          body: '<script type="module" src="./app.js"></script>',
        }),
        "app.js": script("v1", true),
      },
      config: { entry: "./index.html" },
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    await browserPage.goto(app.url("index.html"));
    await waitForApp(browserPage, "v1");
    await settle();

    expect(connections.count()).toBe(1);

    await plantMarker(browserPage);
    app.edit("app.js", script("v2", true));
    await waitForApp(browserPage, "v2");

    expect(await notReloaded(browserPage)).toBe(true);
  });

  it("updates a stylesheet a page's script imports in place", async () => {
    app = await createEntryApp({
      files: {
        "index.html": page({ body: '<script src="./app.js"></script>' }),
        "app.js": `import "./style.css";\n${script("v1")}`,
        "style.css": `body { color: ${RED}; }`,
      },
      config: { entry: "./index.html" },
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    await browserPage.goto(app.url("index.html"));
    await waitForColor(browserPage, RED);
    await settle();

    expect(connections.count()).toBe(1);

    await plantMarker(browserPage);
    app.edit("style.css", `body { color: ${GREEN}; }`);
    await waitForColor(browserPage, GREEN);

    expect(await notReloaded(browserPage)).toBe(true);
  });

  it("runs one client in a page for a script depending on a script, and updates both", async () => {
    const shared = (text) => `export const prefix = ${JSON.stringify(text)};\n`;
    const appScript = (text) =>
      `import { prefix } from "./shared.js";\ndocument.getElementById("app").textContent = prefix + ${JSON.stringify(text)};\nif (module.hot) module.hot.accept();\n`;

    app = await createEntryApp({
      files: { "shared.js": shared("a-"), "app.js": appScript("v1") },
      config: {
        entry: {
          shared: "./shared.js",
          app: { import: "./app.js", dependOn: "shared" },
        },
      },
      scriptsOf: ["app"],
    });
    ({ page: browserPage, browser } = await runBrowser());
    const connections = countConnections(browserPage);

    await browserPage.goto(app.url("app.html"));
    await waitForApp(browserPage, "a-v1");
    await settle();

    expect(connections.count()).toBe(1);

    await plantMarker(browserPage);
    app.edit("app.js", appScript("v2"));
    await waitForApp(browserPage, "a-v2");

    expect(await notReloaded(browserPage)).toBe(true);

    // An entry point's own module has nothing above it to accept it, so a
    // change to it is a reload.
    await settle();
    app.edit("shared.js", shared("b-"));
    await waitForApp(browserPage, "b-v2");
  });

  describeWithPageUpdates("updates to a page's markup and stylesheets", () => {
    it("runs one client in a page entry point, updates its script and reloads for its markup", async () => {
      app = await createEntryApp({
        files: {
          "index.html": page({ body: '<script src="./app.js"></script>' }),
          "app.js": script("v1"),
        },
        config: { entry: "./index.html" },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("index.html"));
      await waitForApp(browserPage, "v1");
      await settle();

      expect(connections.count()).toBe(1);

      await plantMarker(browserPage);
      app.edit("app.js", script("v2"));
      await waitForApp(browserPage, "v2");

      expect(await notReloaded(browserPage)).toBe(true);

      app.edit(
        "index.html",
        page({ title: "edited", body: '<script src="./app.js"></script>' }),
      );
      await waitForTitle(browserPage, "edited");
      await waitForApp(browserPage, "v2");
    });

    it("runs one client in a page with an inline script, and reloads for its markup", async () => {
      const inline = (text) =>
        page({
          body: `<script>document.getElementById("app").textContent = ${JSON.stringify(text)};</script>`,
        });

      app = await createEntryApp({
        files: { "index.html": inline("v1") },
        config: { entry: "./index.html" },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("index.html"));
      await waitForApp(browserPage, "v1");
      await settle();

      expect(connections.count()).toBe(1);

      app.edit("index.html", inline("v2"));
      await waitForApp(browserPage, "v2");
    });

    it("runs one client in a page linking a stylesheet, and applies its edits", async () => {
      const markup = page({
        head: '<link rel="stylesheet" href="./style.css">',
        body: '<script src="./app.js"></script>',
      });

      app = await createEntryApp({
        files: {
          "index.html": markup,
          "style.css": `body { color: ${RED}; }`,
          "app.js": script("v1"),
        },
        config: { entry: "./index.html" },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("index.html"));
      await waitForApp(browserPage, "v1");
      await waitForColor(browserPage, RED);
      await settle();

      expect(connections.count()).toBe(1);

      app.edit("style.css", `body { color: ${GREEN}; }`);
      await waitForColor(browserPage, GREEN);

      // Its script still runs one client after the stylesheet's rebuild.
      await settle();
      await plantMarker(browserPage);
      app.edit("app.js", script("v2"));
      await waitForApp(browserPage, "v2");

      expect(await notReloaded(browserPage)).toBe(true);
    });

    it("runs one client in the page `output.html` makes for a script and a stylesheet", async () => {
      app = await createEntryApp({
        files: {
          "app.js": script("v1"),
          "style.css": `body { color: ${RED}; }`,
        },
        config: {
          entry: { main: ["./app.js", "./style.css"] },
          output: { html: true },
        },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("main.html"));
      await waitForColor(browserPage, RED);
      await settle();

      expect(connections.count()).toBe(1);

      await plantMarker(browserPage);
      app.edit("style.css", `body { color: ${GREEN}; }`);
      await waitForColor(browserPage, GREEN);
    });
  });

  describeWithPageDependOn("a page with no script of its own", () => {
    it("runs one client in a page of markup only, and reloads for its markup", async () => {
      app = await createEntryApp({
        files: { "index.html": page({ title: "v1" }) },
        config: { entry: "./index.html" },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("index.html"));
      await waitForTitle(browserPage, "v1");
      await settle();

      expect(connections.count()).toBe(1);

      app.edit("index.html", page({ title: "v2" }));
      await waitForTitle(browserPage, "v2");
      await settle();

      expect(connections.count()).toBe(2);
    });

    it("runs one client in a page linking only a stylesheet, and applies its edits in place", async () => {
      app = await createEntryApp({
        files: {
          "index.html": page({
            head: '<link rel="stylesheet" href="./style.css">',
          }),
          "style.css": `body { color: ${RED}; }`,
        },
        config: { entry: "./index.html" },
      });
      ({ page: browserPage, browser } = await runBrowser());
      const connections = countConnections(browserPage);

      await browserPage.goto(app.url("index.html"));
      await waitForColor(browserPage, RED);
      await settle();

      expect(connections.count()).toBe(1);

      await plantMarker(browserPage);
      app.edit("style.css", `body { color: ${GREEN}; }`);
      await waitForColor(browserPage, GREEN);

      expect(await notReloaded(browserPage)).toBe(true);
    });
  });
});
