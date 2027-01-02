import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import collectConsole from "../helpers/console-collector";
import {
  INDICATOR_ID,
  acceptedApp,
  closeE2e,
  waitForAppText,
} from "../helpers/e2e";
import createHotApp from "../helpers/hot-app";
import runBrowser from "../helpers/run-browser";

const INDICATOR_ENTRY = require.resolve("../../client-src/indicator.js");
const INDICATOR_STATE_KEY = "__webpack_dev_middleware_hot_indicator_state__";

/**
 * Watch for the badge from inside the page — it only exists for the duration
 * of a rebuild. Presence is recorded race-free by a MutationObserver (an
 * interval could miss a sub-tick rebuild entirely); the badge text, which
 * lives in a shadow root the body observer cannot see into, is additionally
 * sampled on a fast interval.
 * @param {import("puppeteer").Page} page page
 * @returns {Promise<void>} resolved once the watcher is installed
 */
async function installBadgeSampler(page) {
  await page.evaluate((id) => {
    globalThis.__badgeSeen = false;
    globalThis.__badgeTexts = [];

    const record = () => {
      const host = document.getElementById(id);
      if (host) {
        globalThis.__badgeSeen = true;
        globalThis.__badgeTexts.push(
          host.shadowRoot ? host.shadowRoot.textContent : "",
        );
      }
    };

    new MutationObserver(record).observe(document.body, {
      childList: true,
      subtree: true,
    });
    setInterval(record, 10);
  }, INDICATOR_ID);
}

describe("building indicator (browser)", () => {
  let hotApp;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  it("shows the badge during a rebuild and removes it afterwards", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await installBadgeSampler(page);

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await page.evaluate(() => globalThis.__badgeSeen), true);
    // The build finished, so the badge must be gone again.
    await page.waitForFunction(
      (id) => document.getElementById(id) === null,
      { timeout: 30000 },
      INDICATOR_ID,
    );
  });

  it("shows the compilation percentage when hot.progress is enabled", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      hot: { progress: true },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await installBadgeSampler(page);

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    const texts = await page.evaluate(() => globalThis.__badgeTexts);

    assert.strictEqual(
      texts.some((text) => text.includes("%")),
      true,
    );
  });

  it("goes away when every compilation of a multi-compiler build finishes", async () => {
    // Two compilations publishing progress into one stream, and a progress
    // payload carries no name to say whose it is. The guarantee is the same
    // as for one: once nothing is building, nothing is on the page.
    hotApp = await createHotApp({
      hot: { progress: true },
      apps: [
        { name: "a", code: acceptedApp("a1") },
        { name: "b", code: acceptedApp("b1") },
      ],
    });
    ({ page, browser } = await runBrowser());

    await page.goto(`${hotApp.url}page/a`);
    await waitForAppText(page, "a1");
    await installBadgeSampler(page);

    hotApp.edit("a", acceptedApp("a2"));
    await waitForAppText(page, "a2");
    hotApp.edit("b", acceptedApp("b2"));

    assert.strictEqual(await page.evaluate(() => globalThis.__badgeSeen), true);

    await page.waitForFunction(
      (id) => document.getElementById(id) === null,
      { timeout: 60000 },
      INDICATOR_ID,
    );
  });

  it("never appears when progress=false", async () => {
    hotApp = await createHotApp({
      query: "?progress=false",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await installBadgeSampler(page);

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(
      await page.evaluate(() => globalThis.__badgeSeen),
      false,
    );
  });

  it("renders a bar across the top for progress=linear", async () => {
    hotApp = await createHotApp({
      query: "?progress=linear",
      code: acceptedApp("v1"),
      hot: { progress: true },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    // Sampled from inside the page: the indicator only exists while a build
    // is running, which can be shorter than a round trip from the test.
    await page.evaluate((id) => {
      globalThis.__shapes = [];

      const record = () => {
        const host = document.getElementById(id);

        if (!host || !host.shadowRoot) {
          return;
        }

        const child = host.shadowRoot.firstElementChild;

        globalThis.__shapes.push({
          top: host.style.top,
          width: host.style.width,
          right: host.style.right,
          childWidth: child ? child.style.width : null,
        });
      };

      new MutationObserver(record).observe(document.body, {
        childList: true,
        subtree: true,
      });
      setInterval(record, 10);
    }, INDICATOR_ID);

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    const shapes = await page.evaluate(() => globalThis.__shapes);

    assert.ok(shapes.length > 0);
    // Pinned to the top edge and spanning the viewport, rather than the
    // badge's bottom-right corner.
    assert.strictEqual(shapes[0].top, "0px");
    assert.strictEqual(shapes[0].width, "100%");
    assert.strictEqual(shapes[0].right, "");
    // A percentage arrives with the progress payloads, so the filled part is
    // measured rather than sweeping.
    assert.strictEqual(
      shapes.some(
        (shape) =>
          shape.childWidth &&
          shape.childWidth !== "40%" &&
          shape.childWidth.endsWith("%"),
      ),
      true,
    );
  });

  it("does not sweep the bar when motion is declined", async () => {
    hotApp = await createHotApp({
      query: "?progress=linear",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.emulateMediaFeatures([
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    await page.evaluate((id) => {
      globalThis.__animated = [];

      const record = () => {
        const host = document.getElementById(id);
        const child =
          host && host.shadowRoot && host.shadowRoot.firstElementChild;

        if (child) {
          globalThis.__animated.push({
            running: child.getAnimations
              ? child.getAnimations().length
              : "unsupported",
            width: child.style.width,
          });
        }
      };

      new MutationObserver(record).observe(document.body, {
        childList: true,
        subtree: true,
      });
      setInterval(record, 10);
    }, INDICATOR_ID);

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    const samples = await page.evaluate(() => globalThis.__animated);

    assert.ok(samples.length > 0);
    // Nothing moving, and the bar says a build is running by being full
    // instead of by sweeping.
    assert.strictEqual(
      samples.every((sample) => sample.running === 0),
      true,
    );
    assert.strictEqual(
      samples.some((sample) => sample.width === "100%"),
      true,
    );
  });
});

describe("indicator shared state across bundled copies (browser)", () => {
  let hotApp;
  let browser;
  let page;

  /**
   * Two real bundled copies of the indicator module — one per compilation —
   * exposed as globals so the tests can drive both from the page.
   * @param {string} globalName global to expose the copy under
   * @returns {string} app source
   */
  const exposeIndicator = (globalName) =>
    `globalThis.${globalName} = require(${JSON.stringify(INDICATOR_ENTRY)});`;

  const start = async () => {
    hotApp = await createHotApp({
      query: "?progress=false",
      apps: [
        { name: "a", code: exposeIndicator("indicatorA") },
        { name: "b", code: exposeIndicator("indicatorB") },
      ],
    });
    ({ page, browser } = await runBrowser());
  };

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  // A progress payload carries no compilation name, so the client cannot say
  // whose build it belongs to. It must therefore report on the build that is
  // running rather than start one, or in a multi-compiler build a payload
  // from one compilation re-marks a sibling that already finished — and will
  // never report again — as building, and the badge never leaves the page.
  it("does not let progress restart a build that already finished", async () => {
    await start();
    await page.goto(hotApp.url);

    const present = () =>
      page.evaluate((id) => Boolean(document.getElementById(id)), INDICATOR_ID);

    await page.evaluate(() => {
      globalThis.indicatorA.show("Rebuilding…", undefined, "a");
      globalThis.indicatorB.show("Rebuilding…", undefined, "b");
    });

    assert.strictEqual(await present(), true);

    // `b` finishes; `a` is still going, so the badge stays.
    await page.evaluate(() => {
      globalThis.indicatorB.hide("b");
    });

    assert.strictEqual(await present(), true);

    // `a`'s progress arrives. It says nothing about who it belongs to.
    await page.evaluate(() => {
      globalThis.indicatorA.update("Rebuilding… 50%", 50);
    });

    // ... and now `a` finishes too. Nothing is building any more.
    await page.evaluate(() => {
      globalThis.indicatorA.hide("a");
    });

    assert.strictEqual(await present(), false);
  });

  it("reports nothing when no build is running", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.indicatorA.update("Rebuilding… 50%", 50);
    });

    // A payload with no build behind it has nothing to report about, and
    // putting a badge up for it would leave one nothing takes down.
    assert.strictEqual(
      await page.evaluate(
        (id) => Boolean(document.getElementById(id)),
        INDICATOR_ID,
      ),
      false,
    );
  });

  it("stops a sweep when motion is declined mid-build, and recovers", async () => {
    await start();
    await page.goto(hotApp.url);

    const bar = async () =>
      page.evaluate((id) => {
        const host = document.getElementById(id);
        const child =
          host && host.shadowRoot && host.shadowRoot.firstElementChild;

        return child
          ? { width: child.style.width, running: child.getAnimations().length }
          : null;
      }, INDICATOR_ID);

    await page.evaluate(() => {
      globalThis.indicatorA.configure("linear");
      // No percent, so the bar sweeps rather than measuring.
      globalThis.indicatorA.show();
    });

    assert.deepStrictEqual(await bar(), { width: "40%", running: 1 });

    // Declined while it is moving.
    await page.emulateMediaFeatures([
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    await page.waitForFunction(
      (id) =>
        document.getElementById(id).shadowRoot.firstElementChild.getAnimations()
          .length === 0,
      { timeout: 30000 },
      INDICATOR_ID,
    );

    // A sweep cancelled where it happened to be would sit at 40% looking like
    // progress that stalled, and the stale animation reference would make
    // every later call a no-op.
    assert.deepStrictEqual(await bar(), { width: "100%", running: 0 });

    await page.evaluate(() => {
      globalThis.indicatorA.show();
    });

    assert.deepStrictEqual(await bar(), { width: "100%", running: 0 });
  });

  it("does not pile up preference listeners across builds", async () => {
    await start();

    // Tracked per query object rather than as a total, because that is where
    // the mistake hides: `matchMedia` hands back a new `MediaQueryList` every
    // call, so removing from a fresh one still *calls* `removeEventListener`
    // and still leaves the listener attached to the object that has it.
    // Installed before any page script runs, so the client's own calls count.
    await page.evaluateOnNewDocument(() => {
      globalThis.__attached = new Map();

      const real = globalThis.matchMedia.bind(globalThis);

      globalThis.matchMedia = (query) => {
        const list = real(query);
        const add = list.addEventListener.bind(list);
        const remove = list.removeEventListener.bind(list);
        const tally = (delta) => {
          globalThis.__attached.set(
            list,
            (globalThis.__attached.get(list) || 0) + delta,
          );
        };

        list.addEventListener = (...args) => {
          tally(1);

          return add(...args);
        };
        list.removeEventListener = (...args) => {
          tally(-1);

          return remove(...args);
        };

        return list;
      };
    });
    await page.goto(hotApp.url);

    const left = await page.evaluate(() => {
      for (let i = 0; i < 3; i++) {
        globalThis.indicatorA.show("Rebuilding…");
        globalThis.indicatorA.hide();
      }

      let worst = 0;

      for (const count of globalThis.__attached.values()) {
        worst = Math.max(worst, count);
      }

      return { worst, queries: globalThis.__attached.size };
    });

    // Three builds registered on three query objects; none may still be
    // holding a listener afterwards.
    assert.ok(left.queries > 0);
    assert.strictEqual(left.worst, 0);
  });

  it("drives a single badge from a second bundled copy", async () => {
    await start();
    await page.goto(hotApp.url);

    const state = await page.evaluate((id) => {
      globalThis.indicatorA.show("Rebuilding…");
      globalThis.indicatorB.show("Rebuilding… 42%", 42);

      const hosts = document.querySelectorAll(`#${id}`);

      return {
        count: hosts.length,
        text: hosts[0] ? hosts[0].shadowRoot.textContent : "",
      };
    }, INDICATOR_ID);

    // One badge, adopted (not stacked) by the second copy, showing its text.
    assert.strictEqual(state.count, 1);
    assert.ok(state.text.includes("42%"));

    // The state is shared, so the first copy's hide() removes the badge the
    // second copy updated.
    await page.evaluate(() => globalThis.indicatorA.hide());
    assert.strictEqual(
      await page.evaluate((id) => document.getElementById(id), INDICATOR_ID),
      null,
    );
  });

  it("keeps the badge while another copy's source is still building", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.indicatorA.show("Rebuilding a…", undefined, "a");
      globalThis.indicatorB.show("Rebuilding b…", undefined, "b");
      globalThis.indicatorB.hide("b");
    });
    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) !== null,
        INDICATOR_ID,
      ),
      true,
    );

    await page.evaluate(() => globalThis.indicatorA.hide("a"));
    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) !== null,
        INDICATOR_ID,
      ),
      false,
    );
  });

  it("ignores hiding an unknown source and still removes unconditionally", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.indicatorA.show("Rebuilding…", undefined, "a");
      globalThis.indicatorA.hide("unknown");
    });
    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) !== null,
        INDICATOR_ID,
      ),
      true,
    );

    // Without a source the badge is removed even with builds pending.
    await page.evaluate(() => globalThis.indicatorA.hide());
    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) !== null,
        INDICATOR_ID,
      ),
      false,
    );
  });

  it("fills state fields missing from an older copy's shape", async () => {
    await start();
    // An older package version created a leaner shared state before the
    // bundles load.
    await page.evaluateOnNewDocument((key) => {
      globalThis[key] = { host: null };
    }, INDICATOR_STATE_KEY);
    await page.goto(hotApp.url);

    const count = await page.evaluate((id) => {
      globalThis.indicatorA.show("Rebuilding…");
      return document.querySelectorAll(`#${id}`).length;
    }, INDICATOR_ID);

    assert.strictEqual(count, 1);
  });
});

describe("lazy compilation in the building indicator (browser)", () => {
  let hotApp;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  /**
   * @param {import("puppeteer").Page} page page
   * @returns {Promise<string | null>} the badge's text, or null when there is no badge
   */
  const badgeText = (page) =>
    page.evaluate((id) => {
      const host = document.getElementById(id);

      return host ? (host.shadowRoot || host).textContent : null;
    }, INDICATOR_ID);

  it("names the modules a build compiles until that build finishes", async () => {
    // The page's own compilation has a name of its own, so the builds below are
    // a sibling's: the client applies no update for them, which would reload
    // the page.
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?name=page",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({ action: "building", name: "lazy" });
    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "lazy",
      modules: ["./src/a.js", "./src/b.js", "./src/c.js", "./src/d.js"],
    });

    await page.waitForFunction(
      (id) => {
        const host = document.getElementById(id);

        return Boolean(
          host && (host.shadowRoot || host).textContent.includes("./src/a.js"),
        );
      },
      { timeout: 30000 },
      INDICATOR_ID,
    );

    assert.ok(
      (await badgeText(page)).includes(
        "Compiling ./src/a.js, ./src/b.js and 2 more…",
      ),
    );
    await console_.waitFor("compiling ./src/a.js, ./src/b.js");

    hotApp.instance.publish({
      action: "built",
      name: "lazy",
      hash: "lazy",
      errors: [],
      warnings: [],
    });

    await page.waitForFunction(
      (id) => document.getElementById(id) === null,
      { timeout: 30000 },
      INDICATOR_ID,
    );
  });

  it("puts the percentage next to the modules while a build reports progress", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({ action: "building" });
    hotApp.instance.publish({
      action: "lazy-compiling",
      modules: ["./src/settings.js"],
    });
    hotApp.instance.publish({ action: "progress", percent: 42, message: "x" });

    await page.waitForFunction(
      (id) => {
        const host = document.getElementById(id);

        return Boolean(
          host && (host.shadowRoot || host).textContent.includes("42%"),
        );
      },
      { timeout: 30000 },
      INDICATOR_ID,
    );

    assert.ok(
      (await badgeText(page)).includes("Compiling ./src/settings.js… 42%"),
    );
  });

  it("keeps each compilation's modules until that compilation finishes", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      // As above: the builds below are a sibling's.
      query: "?progress=false&name=page",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    const built = (name) => ({
      action: "built",
      name,
      hash: name,
      errors: [],
      warnings: [],
    });
    const waitForBadge = (text) =>
      page.waitForFunction(
        (id, expected) => {
          const host = document.getElementById(id);

          return expected === null
            ? host === null
            : Boolean(
                host &&
                (host.shadowRoot || host).textContent.includes(expected),
              );
        },
        { timeout: 30000 },
        INDICATOR_ID,
        text,
      );

    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "a",
      modules: ["./src/a.js"],
    });
    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "b",
      modules: ["./src/b.js"],
    });
    await waitForBadge("Compiling ./src/a.js, ./src/b.js…");

    hotApp.instance.publish(built("b"));
    await waitForBadge("Compiling ./src/a.js…");

    hotApp.instance.publish(built("a"));
    await waitForBadge(null);

    assert.strictEqual(await badgeText(page), null);
  });

  it("keeps the modules on the badge when another compilation starts", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "a",
      modules: ["./src/a.js"],
    });
    await page.waitForFunction(
      (id) => {
        const host = document.getElementById(id);

        return Boolean(
          host && (host.shadowRoot || host).textContent.includes("./src/a.js"),
        );
      },
      { timeout: 30000 },
      INDICATOR_ID,
    );

    hotApp.instance.publish({ action: "building", name: "b" });
    // Something the page handles after `building`, so that it has been drawn.
    await console_.waitFor("bundle 'b' rebuilding");

    assert.ok((await badgeText(page)).includes("Compiling ./src/a.js…"));
  });

  it("drops the modules when their compilation finishes while another builds", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?name=page",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "a",
      modules: ["./src/a.js"],
    });
    hotApp.instance.publish({ action: "building", name: "b" });
    hotApp.instance.publish({
      action: "built",
      name: "a",
      hash: "a",
      errors: [],
      warnings: [],
    });

    await page.waitForFunction(
      (id) => {
        const host = document.getElementById(id);

        return Boolean(
          host && (host.shadowRoot || host).textContent.includes("Rebuilding"),
        );
      },
      { timeout: 30000 },
      INDICATOR_ID,
    );

    assert.ok(!(await badgeText(page)).includes("./src/a.js"));
  });

  it("names the modules of a compilation called __proto__", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?name=page",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({
      action: "lazy-compiling",
      name: "__proto__",
      modules: ["./src/a.js"],
    });

    await page.waitForFunction(
      (id) => document.getElementById(id) !== null,
      { timeout: 30000 },
      INDICATOR_ID,
    );

    assert.ok((await badgeText(page)).includes("Compiling ./src/a.js…"));

    hotApp.instance.publish({
      action: "built",
      name: "__proto__",
      hash: "proto",
      errors: [],
      warnings: [],
    });

    await page.waitForFunction(
      (id) => document.getElementById(id) === null,
      { timeout: 30000 },
      INDICATOR_ID,
    );

    assert.strictEqual(await badgeText(page), null);
  });

  it("shows nothing for it when the client's lazyCompilation is false", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?lazyCompilation=false&progress=false",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    hotApp.instance.publish({
      action: "lazy-compiling",
      modules: ["./src/settings.js"],
    });
    // Logged still: the console is the developer's to filter.
    await console_.waitFor("compiling ./src/settings.js");

    assert.strictEqual(await badgeText(page), null);
  });
});
