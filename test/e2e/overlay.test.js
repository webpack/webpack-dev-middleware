import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import collectConsole, { normalizeConsole } from "../helpers/console-collector";
import {
  CARD_ID,
  OVERLAY_ID,
  acceptedApp,
  boomApp,
  clickInFrame,
  closeE2e,
  waitForAppText,
  waitForNoOverlay,
  waitForOverlay,
  waitForOverlayText,
  waitForRuntimeListeners,
  warningApp,
} from "../helpers/e2e";
import createHotApp from "../helpers/hot-app";
import runBrowser from "../helpers/run-browser";

const CLIENT_ENTRY = require.resolve("../../client-src/index.js");

describe("error overlay (browser)", () => {
  let hotApp;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  it("stays out of the way when the query disables it", async () => {
    // The empty pair is deliberate: the client parses its own query, and an
    // `&&` must not become a parameter.
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?overlay=false&&logging=info",
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("this is not valid javascript {{{");

    // The build breaks either way; only the overlay is suppressed. Waiting
    // for the client to report the failure keeps this off a bare timeout.
    await console_.waitFor("has 1 errors");

    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) === null,
        OVERLAY_ID,
      ),
      true,
    );
  });

  it("treats an unparsable overlay value as enabled", async () => {
    // Not JSON, so it falls back to "anything but the literal false is on".
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      query: "?overlay=on",
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("this is not valid javascript {{{");
    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "Module parse failed",
      ),
    );
  });

  it("shows build errors and clears when the build recovers", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("this is not valid javascript {{{");
    const frame = await waitForOverlay(page);
    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(text.includes("Module parse failed"));

    // The badge and the highlighted file path, as rendered.
    assert.deepStrictEqual(
      await frame.evaluate(() => {
        const badge = document.querySelector("span");
        return { text: badge.textContent, color: badge.style.backgroundColor };
      }),
      { text: "ERROR", color: "rgb(255, 51, 72)" },
    );
    assert.strictEqual(
      await frame.evaluate(
        () =>
          [...document.querySelectorAll("span")].find(
            (span) => span.textContent === "./app.js",
          )?.style.color,
      ),
      "rgb(141, 214, 249)",
    );
    // The offending code-frame line is highlighted.
    assert.strictEqual(
      await frame.evaluate(() =>
        [...document.querySelectorAll("span")].some(
          (span) => span.style.color === "rgb(255, 107, 107)",
        ),
      ),
      true,
    );

    // webpack's own "See https://…" is linkified into a safe new-tab link.
    assert.deepStrictEqual(
      await frame.evaluate(() => {
        const link = document.querySelector("a");
        return (
          link && {
            href: link.getAttribute("href"),
            target: link.getAttribute("target"),
            rel: link.getAttribute("rel"),
          }
        );
      }),
      {
        href: "https://webpack.js.org/concepts#loaders",
        target: "_blank",
        rel: "noopener noreferrer",
      },
    );

    hotApp.edit(acceptedApp("fixed"));
    await waitForNoOverlay(page);

    // The recovery build also applies (directly or via the full-reload
    // fallback, depending on how webpack chained the broken build's hashes).
    await page.waitForFunction(
      () => document.getElementById("app")?.textContent === "fixed",
      { timeout: 30000 },
    );
    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("re-mounts the overlay after something wiped it from the DOM", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken and wiped {{{");
    await waitForOverlay(page);

    // A framework re-rendering the page removes the iframe behind our back.
    await page.evaluate(
      (id) => document.getElementById(id).remove(),
      OVERLAY_ID,
    );

    // An unchanged rebuild re-publishes the identical problem set — the
    // unchanged-set guard must re-mount instead of skipping the render.
    hotApp.instance.invalidate();

    const frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("Module parse failed"),
    );
    assert.notStrictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("dismisses the overlay when pressing Escape on the host page", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("also broken {{{");
    const frame = await waitForOverlay(page);

    // The card advertises exactly what this test is about to do.
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "Click outside, press Esc, or fix the code to dismiss.",
      ),
    );

    await page.keyboard.press("Escape");
    await waitForNoOverlay(page);

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("takes focus when it opens and hands it back when it closes", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    // Something on the page holds focus before the overlay appears.
    await page.evaluate(() => {
      const input = document.createElement("input");

      input.id = "focus-me";
      document.body.appendChild(input);
      input.focus();
    });

    hotApp.edit("broken while focused {{{");
    const frame = await waitForOverlay(page);

    // Focus reaches into the frame, so Escape and the arrow keys work without
    // clicking first, and a screen reader lands on the problem.
    assert.strictEqual(
      await frame.evaluate(() =>
        document.activeElement
          ? document.activeElement.getAttribute("aria-label")
          : null,
      ),
      "Close",
    );

    // The frame is announced by name rather than by its `about:blank` url.
    assert.ok(await page.$eval(`#${OVERLAY_ID}`, (element) => element.title));

    await page.keyboard.press("Escape");
    await waitForNoOverlay(page);

    // Focus goes back where it was, rather than being lost with the removed
    // frame and sending the next Tab to the top of the document.
    assert.strictEqual(
      await page.evaluate(() =>
        document.activeElement ? document.activeElement.id : null,
      ),
      "focus-me",
    );
  });

  it("hands focus back to a control inside a shadow root", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    await page.evaluate(() => {
      const host = document.createElement("div");

      document.body.appendChild(host);

      const input = document.createElement("input");

      input.id = "in-shadow";
      host.attachShadow({ mode: "open" }).appendChild(input);
      input.focus();
    });

    hotApp.edit("broken while a shadow control is focused {{{");
    await waitForOverlay(page);
    await page.keyboard.press("Escape");
    await waitForNoOverlay(page);

    // `document.activeElement` names the host rather than the control, and a
    // host that does not delegate focus cannot be focused at all — so without
    // descending into the root first, focus is simply dropped here.
    assert.strictEqual(
      await page.evaluate(() => {
        const active = document.activeElement;
        const inner =
          active && active.shadowRoot && active.shadowRoot.activeElement;

        return inner ? inner.id : null;
      }),
      "in-shadow",
    );
  });

  it("dismisses on backdrop and close-button clicks, but not inside the card", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken for clicks {{{");
    let frame = await waitForOverlay(page);

    // Clicking inside the card keeps the overlay open…
    await clickInFrame(page, frame, `#${CARD_ID}`);
    assert.notStrictEqual(await page.$(`#${OVERLAY_ID}`), null);

    // …clicking the backdrop (top-left corner, away from the centered card)
    // dismisses it.
    await page.mouse.click(5, 5);
    await waitForNoOverlay(page);

    // A reload brings the overlay back through the catch-up sync — dismiss
    // it again through the close (×) button.
    await page.reload();
    frame = await waitForOverlay(page);
    await clickInFrame(page, frame, '[aria-label="Close"]');
    await waitForNoOverlay(page);

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("ignores an error event carrying neither an error nor a message", async () => {
    hotApp = await createHotApp({ code: boomApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    // Some browsers and extensions emit a bare `error` event with nothing to
    // report; there is no overlay to show for it.
    await page.evaluate(() => {
      globalThis.dispatchEvent(new ErrorEvent("error", {}));
    });

    // Checked before the real error: a blank overlay created here would be
    // reused by it, and the assertion below would pass either way.
    assert.strictEqual(
      await page.evaluate(
        (id) => document.getElementById(id) === null,
        OVERLAY_ID,
      ),
      true,
    );

    // A real error still gets through, which also proves the listener is live
    // rather than the empty event having torn it down.
    await page.evaluate(() => {
      globalThis.boom("a real one");
    });

    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "a real one",
      ),
    );
  });

  it("catches runtime errors and renders their message as text, not markup", async () => {
    hotApp = await createHotApp({
      // The error must be thrown from the page's own script — errors raised
      // inside evaluate() surface to window.onerror as opaque "Script error".
      code: boomApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    // The message doubles as an XSS probe: it must render as text.
    await page.evaluate(() => {
      globalThis.boom(
        'runtime boom <img src=x onerror="window.__xss=1"> See https://example.com/a.',
      );
    });

    const frame = await waitForOverlay(page);
    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(text.includes("runtime boom"));
    // Linkified with the sentence-ending dot kept out of the href.
    assert.strictEqual(
      await frame.evaluate(() =>
        document.querySelector("a")?.getAttribute("href"),
      ),
      "https://example.com/a",
    );
    assert.ok(text.includes("https://example.com/a."));
    assert.strictEqual(
      await frame.evaluate(() => document.querySelector("img") !== null),
      false,
    );
    // The onerror payload would run in the iframe's realm — check it there.
    assert.strictEqual(await frame.evaluate(() => globalThis.__xss), undefined);
  });

  it("ignores errors already caught by a React error boundary", async () => {
    hotApp = await createHotApp({
      // The function name lands in the real stack — the same marker React's
      // dev build leaves on errors its boundaries already handled.
      code: `
        document.getElementById("app").textContent = "v1";
        globalThis.boomThroughBoundary = (message) => {
          function invokeGuardedCallbackDev() {
            throw new Error(message);
          }
          setTimeout(invokeGuardedCallbackDev, 0);
        };
        globalThis.boom = (message) => {
          setTimeout(() => {
            throw new Error(message);
          }, 0);
        };
      `,
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    await page.evaluate(() => globalThis.boomThroughBoundary("handled"));
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);

    // The listeners are live: a plain error still lands in the overlay.
    await page.evaluate(() => globalThis.boom("unhandled"));
    const frame = await waitForOverlay(page);
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "unhandled",
      ),
    );
  });

  it("resets the runtime slot on a clean build", async () => {
    hotApp = await createHotApp({ code: boomApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    await page.evaluate(() => globalThis.boom("boom-before"));
    let frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("boom-before"),
    );

    // A clean rebuild clears the accumulated runtime errors through the
    // reporter…
    hotApp.edit(boomApp("v2"));
    await waitForAppText(page, "v2");
    await waitForNoOverlay(page);
    // The fixture does not accept updates, so every rebuild is a full reload.
    // A second one — the watcher seeing the same write twice, which file
    // timestamp granularity makes possible — would land in the middle of the
    // evaluate below and destroy its execution context, so wait until no
    // further build is pending before touching the page again.
    await hotApp.settle();
    // Reloaded, so the listeners are attached afresh; racing them fails the
    // same way.
    await waitForRuntimeListeners(page);

    // …so the next error starts a fresh slot instead of paging after the
    // old one.
    await page.evaluate(() => globalThis.boom("boom-after"));
    frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("boom-after"),
    );

    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(!text.includes("boom-before"));
    assert.ok(!text.includes("1 / 2"));
  });

  it("shows build warnings (dev-server parity)", async () => {
    hotApp = await createHotApp({
      // `require(<expression>)` produces webpack's "Critical dependency"
      // warning without failing the build.
      code: warningApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    // The warning arrives with the connect-time sync — no rebuild needed.
    const frame = await waitForOverlay(page);
    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(text.includes("WARNING"));
    assert.ok(text.includes("Critical dependency"));
    assert.strictEqual(
      await frame.evaluate(
        () => document.querySelector("span").style.backgroundColor,
      ),
      "rgb(255, 211, 14)",
    );

    // A build without the warning clears the overlay again.
    hotApp.edit(acceptedApp("fixed"));
    await waitForNoOverlay(page);
    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("escalates a warning overlay to an error overlay", async () => {
    hotApp = await createHotApp({
      code: warningApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("Critical dependency"),
    );

    // The build breaks: the same overlay now shows the error instead.
    hotApp.edit("broken after warning {{{");
    await frame.waitForFunction(
      () =>
        document.body.textContent.includes("Module parse failed") &&
        !document.body.textContent.includes("Critical dependency"),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes("ERROR"),
    );
  });

  it("turns an error overlay into a warning overlay on partial recovery", async () => {
    hotApp = await createHotApp({ code: "broken from the start {{{" });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForOverlay(page);

    // Recovering into a warning-carrying build replaces the error content
    // (possibly via the reload fallback, which re-syncs the warning). The
    // overlay is read through the page realm so a reload cannot detach it.
    hotApp.edit(`
        document.getElementById("app").textContent = "v1";
        const dep = "./nothing";
        try {
          require(dep);
        } catch (err) {
          // expected
        }
        if (module.hot) {
          module.hot.accept();
        }
      `);
    // Read by the wait itself: the recovery reloads the page, and a separate
    // read afterwards loses its execution context to that navigation.
    const text = await waitForOverlayText(page, {
      includes: ["Critical dependency"],
      excludes: ["Module parse failed"],
    });

    assert.ok(text.includes("WARNING"));
  });

  it('overlay={"runtimeErrors":false} leaves runtime errors uncaught', async () => {
    hotApp = await createHotApp({
      query: '?overlay={"runtimeErrors":false}',
      code: boomApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    // No gate here on purpose: this configuration never attaches the runtime
    // listeners, which is the whole point of the test.

    await page.evaluate(() => globalThis.boom("uncaught boom"));
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it('overlay={"warnings":false} suppresses warnings (dev-server shape)', async (t) => {
    hotApp = await createHotApp({
      query: '?overlay={"warnings":false}',
      code: warningApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    // The warning still reaches the console — just not the DOM.
    await console_.waitFor("Critical dependency");

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
    t.assert.snapshot(normalizeConsole(console_.messages));
  });

  it("keeps warnings out of the payload when the stats option does", async (t) => {
    hotApp = await createHotApp({
      // One setting governs what a build reports in the terminal and in the
      // browser; `hot.statsOptions` is deprecated and must not be used here.
      stats: "errors-only",
      code: warningApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await console_.waitFor("connected");

    // The sync arrived (connected implies it); give rendering a beat.
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
    // Just the connect — the warning never entered the payload.
    t.assert.snapshot(normalizeConsole(console_.messages));
  });

  it("applies a warnings filter function from the query (dev-server parity)", async () => {
    hotApp = await createHotApp({
      query:
        '?overlay={"warnings":"function(message){return message.includes(`a.js`)}"}',
      // Two warning-producing modules; the filter keeps only a.js's warning.
      code: `
        document.getElementById("app").textContent = "v1";
        try {
          require("./a");
        } catch (err) {
          // expected
        }
        try {
          require("./b");
        } catch (err) {
          // expected
        }
        if (module.hot) {
          module.hot.accept();
        }
      `,
      files: {
        "a.js":
          'const depA = "./nothing"; try { require(depA); } catch (err) {}',
        "b.js":
          'const depB = "./nothing"; try { require(depB); } catch (err) {}',
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);
    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(text.includes("./a.js"));
    assert.ok(!text.includes("./b.js"));
  });

  it("paginates multiple problems with a counter", async (t) => {
    hotApp = await createHotApp({
      // try/catch: the emitted modules re-throw their parse error at require
      // time, and an uncaught throw would add a third, runtime-error problem.
      code: `
        try {
          require("./a");
        } catch (err) {
          // expected
        }
        try {
          require("./b");
        } catch (err) {
          // expected
        }
      `,
      files: {
        "a.js": "broken a {{{",
        "b.js": "broken b {{{",
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);

    // Both errors also reach the console, joined into a single error call —
    // snapshotted once the second one's code frame is in.
    await console_.waitFor("broken b {{{");
    t.assert.snapshot(normalizeConsole(console_.messages));

    // One problem at a time, with a counter.
    await frame.waitForFunction(() =>
      document.body.textContent.includes("1 / 2"),
    );

    await frame.click('[aria-label="Next problem"]');
    await frame.waitForFunction(() =>
      document.body.textContent.includes("2 / 2"),
    );

    // Real keyboard navigation — the frame has focus after the click.
    await page.keyboard.press("ArrowLeft");
    await frame.waitForFunction(() =>
      document.body.textContent.includes("1 / 2"),
    );
    await page.keyboard.press("ArrowRight");
    await frame.waitForFunction(() =>
      document.body.textContent.includes("2 / 2"),
    );

    // Clamped at the last page.
    await frame.click('[aria-label="Next problem"]');
    await page.keyboard.press("ArrowRight");
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes("2 / 2"),
    );
  });

  it("keeps focus on the navigation across a page change", async () => {
    hotApp = await createHotApp({
      code: `
        try {
          require("./a");
        } catch (err) {
          // expected
        }
        try {
          require("./b");
        } catch (err) {
          // expected
        }
      `,
      files: {
        "a.js": "broken a {{{",
        "b.js": "broken b {{{",
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);

    await frame.waitForFunction(() =>
      document.body.textContent.includes("1 / 2"),
    );
    await frame.click('[aria-label="Previous problem"]');
    await frame.click('[aria-label="Next problem"]');
    await frame.waitForFunction(() =>
      document.body.textContent.includes("2 / 2"),
    );

    // Turning the page rebuilds the card, which destroys the very button that
    // was clicked. Handing focus to its replacement is what keeps a keyboard
    // user on the navigation rather than dropping them at the top of the card
    // after the first press.
    assert.strictEqual(
      await frame.evaluate(() =>
        document.activeElement
          ? document.activeElement.getAttribute("aria-label")
          : null,
      ),
      "Next problem",
    );
  });

  it("shows the full problem list when paginate=false", async () => {
    hotApp = await createHotApp({
      query: '?overlay={"paginate":false}',
      code: `
        try {
          require("./a");
        } catch (err) {
          // expected
        }
        try {
          require("./b");
        } catch (err) {
          // expected
        }
      `,
      files: {
        "a.js": "broken a {{{",
        "b.js": "broken b {{{",
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);
    await frame.waitForFunction(
      () =>
        document.body.textContent.includes("broken a {{{") &&
        document.body.textContent.includes("broken b {{{"),
    );

    // Both problems at once, no pager.
    assert.ok(
      !(await frame.evaluate(() => document.body.textContent)).includes(
        "1 / 2",
      ),
    );
  });

  it("accumulates runtime errors and pages between them", async () => {
    hotApp = await createHotApp({
      code: boomApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    await page.evaluate(() => globalThis.boom("boom-one"));
    const frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("boom-one"),
    );

    // A second error joins the pager; the newest one is shown.
    await page.evaluate(() => globalThis.boom("boom-two"));
    await frame.waitForFunction(
      () =>
        document.body.textContent.includes("boom-two") &&
        document.body.textContent.includes("2 / 2"),
    );

    // The previous error stays reachable.
    await frame.click('[aria-label="Previous problem"]');
    await frame.waitForFunction(() =>
      document.body.textContent.includes("boom-one"),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes("1 / 2"),
    );
  });

  it("shows unhandled promise rejections", async () => {
    hotApp = await createHotApp({
      // The rejection must originate from the page's own script so the
      // unhandledrejection event carries the real reason.
      code: `
        document.getElementById("app").textContent = "v1";
        globalThis.rejectSoon = (message) => {
          setTimeout(() => {
            Promise.reject(new Error(message));
          }, 0);
        };
      `,
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    await page.evaluate(() => globalThis.rejectSoon("rejected-boom"));

    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "rejected-boom",
      ),
    );
  });

  it("says so when the editor endpoint cannot open the file", async () => {
    hotApp = await createHotApp({
      query: '?overlay={"openEditorEndpoint":"/__open-editor"}',
      code: acceptedApp("v1"),
      setup: (server) => {
        server.get("/__open-editor", (_req, res) => {
          res.status(500).end();
        });
      },
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);

    hotApp.edit("broken for a broken editor {{{");
    const frame = await waitForOverlay(page);
    const chip = await frame.waitForSelector("[data-open-file]", {
      timeout: 30000,
    });

    await chip.click();

    // Nothing visible happens when the endpoint cannot do it, so a reader who
    // clicked is left wondering whether they missed the reference.
    await console_.waitFor("Could not open ./app.js:1:7 in your editor");
    await frame.waitForFunction(
      () =>
        document
          .querySelector("[data-open-file]")
          .getAttribute("title")
          .indexOf("Could not open") === 0,
      { timeout: 30000 },
    );

    assert.strictEqual(
      await chip.evaluate((element) => element.getAttribute("title")),
      "Could not open ./app.js:1:7 in your editor",
    );
    // The reason and which endpoint was asked, so it can be checked.
    assert.ok(console_.messages.join("\n").includes("answered 500"));
    assert.ok(console_.messages.join("\n").includes("/__open-editor"));
  });

  it("opens the clicked file reference through the configured endpoint", async () => {
    /** @type {string[]} */
    const opened = [];

    hotApp = await createHotApp({
      query: '?overlay={"openEditorEndpoint":"/__open-editor"}',
      code: acceptedApp("v1"),
      setup: (server) => {
        server.get("/__open-editor", (req, res) => {
          opened.push(String(req.query.fileName));
          res.end();
        });
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken for the editor {{{");
    const frame = await waitForOverlay(page);
    const chip = await frame.waitForSelector("[data-open-file]", {
      timeout: 30000,
    });

    // The chip carries webpack's real file:line:column reference, and
    // clicking it reaches the server-side route.
    assert.strictEqual(
      await chip.evaluate((el) => el.getAttribute("data-open-file")),
      "./app.js:1:7",
    );

    await chip.click();
    const start = Date.now();
    while (opened.length === 0 && Date.now() - start < 30000) {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }

    assert.deepStrictEqual(opened, ["./app.js:1:7"]);
  });

  // So the server can tell the overlay's request from one another page made.
  it("sends the client's token along to the endpoint", async () => {
    /** @type {string[]} */
    const tokens = [];

    // Over the WebSocket transport, where the fixtures require a token.
    hotApp = await createHotApp({
      query: '?overlay={"openEditorEndpoint":"/__open-editor"}',
      code: acceptedApp("v1"),
      transport: "ws",
      setup: (server) => {
        server.get("/__open-editor", (req, res) => {
          tokens.push(String(req.query.token));
          res.end();
        });
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken for a token {{{");
    const frame = await waitForOverlay(page);
    const chip = await frame.waitForSelector("[data-open-file]", {
      timeout: 30000,
    });

    await chip.click();
    const start = Date.now();
    while (tokens.length === 0 && Date.now() - start < 30000) {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }

    assert.strictEqual(typeof hotApp.instance.token, "string");
    assert.deepStrictEqual(tokens, [hotApp.instance.token]);
  });

  it("does not mark file chips when no endpoint is configured", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken without editor {{{");
    const frame = await waitForOverlay(page);

    assert.strictEqual(await frame.$("[data-open-file]"), null);
  });

  it("applies custom card styles and ansi colors from the query", async () => {
    hotApp = await createHotApp({
      query:
        '?overlay={"styles":{"maxWidth":"500px"},"ansiColors":{"red":"00ff00"}}',
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    hotApp.edit("broken in green {{{");
    const frame = await waitForOverlay(page);

    // The remapped red drives the problem color; the style override lands
    // on the card.
    assert.deepStrictEqual(
      await frame.evaluate((id) => {
        const card = document.getElementById(id);
        return {
          maxWidth: card.style.maxWidth,
          border: card.style.borderTopColor,
          badge: card.querySelector("span").style.backgroundColor,
        };
      }, CARD_ID),
      {
        maxWidth: "500px",
        border: "rgb(0, 255, 0)",
        badge: "rgb(0, 255, 0)",
      },
    );
  });

  it("renders under an enforced Trusted Types CSP with the configured policy", async () => {
    hotApp = await createHotApp({
      query: '?overlay={"trustedTypesPolicyName":"wdm-test"}',
      code: acceptedApp("v1"),
      // Real enforcement, which jsdom cannot do: every HTML sink must go
      // through the "wdm-test" policy or Chrome throws. The about:blank
      // overlay iframe inherits this policy from the page.
      pageHeaders: {
        "Content-Security-Policy":
          "require-trusted-types-for 'script'; trusted-types wdm-test",
      },
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("broken by csp {{{");

    // The overlay renders — proof that every innerHTML write went through
    // the configured policy (a raw write, or a policy under any other name,
    // would have thrown under this CSP).
    const frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("Module parse failed"),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "broken by csp",
      ),
    );
  });

  it("renders styled under a strict style-src CSP", async () => {
    hotApp = await createHotApp({
      code: acceptedApp("v1"),
      // No `'unsafe-inline'`: the parser drops every `style` attribute in
      // inserted HTML, which is how `ansi-html` and the highlighters colour a
      // message. `normalizeInlineStyles` re-applies them through the CSSOM,
      // which CSP always allows — nothing here worked by accident.
      pageHeaders: {
        "Content-Security-Policy": "default-src 'self'; style-src 'self'",
      },
    });
    ({ page, browser } = await runBrowser());
    /** @type {string[]} */
    const pageErrors = [];

    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("broken by csp {{{");

    const frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("Module parse failed"),
    );

    const styled = await frame.evaluate(() => {
      const card = document.getElementById(
        "webpack-dev-middleware-hot-overlay-card",
      );
      const withStyle = [...card.querySelectorAll("[style]")];

      return {
        card: card.style.background,
        // Every `style` attribute the parser ignored is on the element.
        applied: withStyle.filter((element) => element.style.cssText.length > 0)
          .length,
        total: withStyle.length,
      };
    });

    assert.ok(styled.total > 0);
    assert.strictEqual(styled.applied, styled.total);
    assert.strictEqual(styled.card, "rgb(16, 22, 25)");
    assert.deepStrictEqual(pageErrors, []);
  });

  it("does not appear when overlay=false", async () => {
    hotApp = await createHotApp({
      query: "?overlay=false",
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);

    hotApp.edit("broken again {{{");
    // The problem still reaches the console — just not the DOM.
    await console_.waitFor("Module parse failed");

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });
});

describe("error overlay parity with webpack-dev-server (browser)", () => {
  let hotApp;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  it("keeps an error the filter accepts", async () => {
    hotApp = await createHotApp({
      query:
        '?overlay={"errors":"function(message){return message.includes(`keep-me`)}"}',
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("keep-me is not valid javascript {{{");
    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "keep-me",
      ),
    );
  });

  it("shows no overlay when the errors filter rejects everything", async () => {
    hotApp = await createHotApp({
      query: '?overlay={"errors":"function(){return false}"}',
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("rejected by the filter {{{");
    // The build problem still reaches the console — just not the DOM.
    await console_.waitFor("Module parse failed");

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("shows an error raised by the very first build", async () => {
    // Broken before the browser ever connects, so the overlay has to come
    // from the catch-up sync rather than from a rebuild.
    hotApp = await createHotApp({ code: "broken from the start {{{" });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "Module parse failed",
      ),
    );
  });

  it("replaces the overlay when a rebuild is still broken", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("first breakage {{{");
    let frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "first breakage",
      ),
    );

    // A second, different failure must replace the first rather than leaving
    // the stale one on screen.
    hotApp.edit("second breakage {{{");
    frame = await waitForOverlay(page);
    await frame.waitForFunction(() =>
      document.body.textContent.includes("second breakage"),
    );

    assert.ok(
      !(await frame.evaluate(() => document.body.textContent)).includes(
        "first breakage",
      ),
    );
  });

  it("dismisses with Escape more than once", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    hotApp.edit("broken once {{{");
    await waitForOverlay(page);
    await page.keyboard.press("Escape");
    await waitForNoOverlay(page);

    // Dismissing must not tear down whatever lets the next problem re-open
    // it — a listener removed for good would leave the page blind.
    hotApp.edit("broken twice {{{");
    await waitForOverlay(page);
    await page.keyboard.press("Escape");
    await waitForNoOverlay(page);

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("escapes markup in a build error instead of rendering it", async () => {
    hotApp = await createHotApp({ code: acceptedApp("v1") });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");

    // The error text carries markup, which must reach the card as text.
    hotApp.edit("const bad = \"<img src=x onerror='globalThis.xss=1'>\" {{{");
    const frame = await waitForOverlay(page);

    assert.strictEqual(
      await frame.evaluate(() => document.querySelectorAll("img").length),
      0,
    );
    assert.strictEqual(await page.evaluate(() => globalThis.xss), undefined);
  });

  it("keeps a runtime error the filter accepts and drops the one it rejects", async () => {
    hotApp = await createHotApp({
      // Encoded in both layers webpack-dev-server uses: the function through
      // `encodeURIComponent`, then the whole parameter through
      // `URLSearchParams`. The outer layer is what keeps a `!` out of the
      // entry request, which webpack would otherwise read as its
      // inline-loader separator.
      query: `?${new URLSearchParams({
        overlay: JSON.stringify({
          runtimeErrors: encodeURIComponent(
            "function(error){return !/Injected/.test(error.message)}",
          ),
        }),
      })}`,
      code: boomApp("v1"),
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await waitForRuntimeListeners(page);

    // Rejected by the filter, so nothing appears.
    await page.evaluate(() => globalThis.boom("Injected error"));
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);

    // Accepted, so the filter is doing the deciding rather than suppressing
    // everything — which a filter that failed to decode would also look like.
    await page.evaluate(() => globalThis.boom("kept boom"));
    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "kept boom",
      ),
    );
  });

  it("keeps a runtime error thrown while the entry was still evaluating", async () => {
    hotApp = await createHotApp({
      // Throws as the entry evaluates, which is before the transport's
      // handshake completes. The build itself succeeded, so the catch-up sync
      // that follows reports no problems at all.
      //
      // `subscribeAll` runs after the message has been fully processed, so it
      // is the gate for "the sync has been handled" — waiting on a log line
      // would not do, since a sync that changes nothing writes none.
      code: `
        globalThis.handled = [];
        require(${JSON.stringify(CLIENT_ENTRY)}).subscribeAll((obj) => {
          globalThis.handled.push(obj.action);
        });
        throw new Error("Injected error");
      `,
    });
    ({ page, browser } = await runBrowser());

    await page.goto(hotApp.url);

    const frame = await waitForOverlay(page);

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "Injected error",
      ),
    );

    // The sync must not take the overlay down with it: a build that succeeded
    // says nothing about an error the page threw on its own. This is
    // webpack-dev-server#5024.
    await page.waitForFunction(
      () => globalThis.handled && globalThis.handled.includes("sync"),
      { timeout: 30000 },
    );

    assert.notStrictEqual(await page.$(`#${OVERLAY_ID}`), null);
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "Injected error",
      ),
    );
  });
});

describe("overlay shared state across bundled copies (browser)", () => {
  const OVERLAY_ENTRY = require.resolve("../../client-src/overlay.js");
  const OVERLAY_STATE_KEY = "__webpack_dev_middleware_hot_overlay_state__";

  let hotApp;
  let browser;
  let page;

  /**
   * Two real bundled copies of the overlay module — one per compilation —
   * exposed as globals so the tests can drive both from the page.
   * @param {string} globalName global to expose the copy under
   * @returns {string} app source
   */
  const exposeOverlay = (globalName) =>
    `globalThis.${globalName} = require(${JSON.stringify(OVERLAY_ENTRY)});
     globalThis.boom = (message) => {
       setTimeout(() => {
         throw new Error(message);
       }, 0);
     };`;

  const start = async () => {
    hotApp = await createHotApp({
      // overlay=false keeps the real hot clients from reporting into the
      // overlay these tests drive themselves.
      query: "?overlay=false",
      apps: [
        { name: "a", code: exposeOverlay("overlayA") },
        { name: "b", code: exposeOverlay("overlayB") },
      ],
    });
    ({ page, browser } = await runBrowser());
  };

  /**
   * @returns {Promise<import("puppeteer").Frame>} the overlay iframe's frame
   */
  const overlayFrame = async () => {
    const handle = await page.waitForSelector(`#${OVERLAY_ID}`, {
      timeout: 30000,
    });

    return handle.contentFrame();
  };

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  it("shows the problems of two copies in the same overlay", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["boom from copy A"]);
      globalThis.overlayB.showProblems("errors", ["boom from copy B"], "b");
    });

    // One iframe: the second copy adopted it instead of stacking another,
    // and both sources are paginated together in the union.
    assert.strictEqual(
      await page.evaluate(() => document.querySelectorAll("iframe").length),
      1,
    );

    const frame = await overlayFrame();

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "boom from copy A",
      ),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes("1 / 2"),
    );

    await frame.click('[aria-label="Next problem"]');
    await frame.waitForFunction(() =>
      document.body.textContent.includes("boom from copy B"),
    );

    // The state is shared both ways: dismissing from the first copy removes
    // the overlay the second copy rendered into.
    await page.evaluate(() => globalThis.overlayA.clear());
    assert.strictEqual(
      await page.evaluate(() => document.querySelectorAll("iframe").length),
      0,
    );
  });

  it("prefers one copy's errors over another copy's warnings", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["boom from copy A"]);
      globalThis.overlayB.showProblems(
        "warnings",
        ["careful from copy B"],
        "b",
      );
    });

    const frame = await overlayFrame();
    const errorRed = "rgb(255, 51, 72)";
    const warningYellow = "rgb(255, 211, 14)";

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "boom from copy A",
      ),
    );
    assert.ok(
      !(await frame.evaluate(() => document.body.textContent)).includes(
        "careful from copy B",
      ),
    );
    assert.strictEqual(
      await frame.evaluate(
        (id) => document.getElementById(id).style.borderTopColor,
        CARD_ID,
      ),
      errorRed,
    );

    // Once the erroring source recovers, the warnings surface.
    await page.evaluate(() => globalThis.overlayA.clear(""));
    await frame.waitForFunction(() =>
      document.body.textContent.includes("careful from copy B"),
    );
    assert.strictEqual(
      await frame.evaluate(
        (id) => document.getElementById(id).style.borderTopColor,
        CARD_ID,
      ),
      warningYellow,
    );
  });

  it("does not re-render when a copy clears a source that reported nothing", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["a", "b"], "x");
    });

    const frame = await overlayFrame();

    await frame.evaluate((id) => {
      globalThis.__cardChild = document.getElementById(id).firstElementChild;
    }, CARD_ID);

    // What the reporter does on every clean build of its own bundle.
    await page.evaluate(() => globalThis.overlayB.clear("never-reported"));

    // Same DOM nodes — the card the other copy is showing was not rebuilt.
    assert.strictEqual(
      await frame.evaluate(
        (id) =>
          globalThis.__cardChild ===
          document.getElementById(id).firstElementChild,
        CARD_ID,
      ),
      true,
    );
    assert.notStrictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("names the overlay element what the embedder asked for", async () => {
    await start();
    await page.goto(hotApp.url);

    const ids = await page.evaluate(() => {
      globalThis.overlayA.default({ id: "embedder-chosen-overlay" });
      globalThis.overlayA.showProblems("errors", ["boom"]);

      const host = document.querySelector("#embedder-chosen-overlay");

      return {
        host: Boolean(host),
        card:
          Boolean(host) &&
          Boolean(
            host.contentDocument.querySelector("#embedder-chosen-overlay-card"),
          ),
        // Nothing may be left under the default id, or a package embedding
        // this one would ship two ids and its users would query the wrong one.
        default: Boolean(
          document.querySelector("#webpack-dev-middleware-hot-overlay"),
        ),
      };
    });

    assert.deepStrictEqual(ids, { host: true, card: true, default: false });
  });

  it("honors the runtime filter configured by a later copy", async () => {
    await start();
    await page.goto(hotApp.url);

    // The first copy attaches the window listeners; a runtime error lands in
    // the overlay, proving they are live.
    await page.evaluate(() => {
      globalThis.overlayA.default({ catchRuntimeError: true });
      globalThis.boom("caught-by-A");
    });
    await page.waitForSelector(`#${OVERLAY_ID}`, { timeout: 30000 });
    await page.evaluate(() => globalThis.overlayA.clear());

    // A later copy swaps in a rejecting filter — the listeners the first
    // copy attached must honor it.
    await page.evaluate(() => {
      globalThis.overlayB.default({ catchRuntimeError: () => false });
      globalThis.boom("filtered-out");
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("resets the page for a new problem set and keeps it for a re-publish", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["first boom", "second boom"]);
    });
    const frame = await overlayFrame();
    await frame.click('[aria-label="Next problem"]');
    await frame.waitForFunction(() =>
      document.body.textContent.includes("2 / 2"),
    );

    // Re-publishing the same problems (every clean rebuild does) keeps the
    // page the user navigated to…
    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["first boom", "second boom"]);
    });
    await frame.waitForFunction(() =>
      document.body.textContent.includes("2 / 2"),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "second boom",
      ),
    );

    // …while a different set starts back at the first page.
    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", [
        "new first",
        "new second",
        "new third",
      ]);
    });
    await frame.waitForFunction(() =>
      document.body.textContent.includes("1 / 3"),
    );
    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes(
        "new first",
      ),
    );
  });

  it("fills state fields missing from an older copy's shape", async () => {
    await start();
    // Clearing with nothing shown is a no-op (a throw would reject here).
    await page.evaluate(() => globalThis.overlayA?.clear());
    // An older package version created a leaner shared state before the
    // bundles load.
    await page.evaluateOnNewDocument((key) => {
      globalThis[key] = { frame: null, card: null };
    }, OVERLAY_STATE_KEY);
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["boom"], "newer");
    });

    assert.strictEqual(
      await page.evaluate(() => document.querySelectorAll("iframe").length),
      1,
    );
  });

  it("restyles a card that is already open", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["styled"], "a");
    });
    await overlayFrame();

    // Configuring while a card exists has to reach that card, not only the
    // next one rendered.
    await page.evaluate(() => {
      globalThis.overlayA.default({
        overlayStyles: { background: "rgb(1, 2, 3)" },
      });
    });

    const frame = await overlayFrame();

    assert.strictEqual(
      await frame.evaluate(
        (id) => document.getElementById(id).style.background,
        CARD_ID,
      ),
      "rgb(1, 2, 3)",
    );
  });

  it("renders an empty problem without markup", async () => {
    await start();
    await page.goto(hotApp.url);

    // An empty message still opens the overlay; the encoder has nothing to
    // escape and must not fall over on it.
    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", [""], "a");
    });

    const frame = await overlayFrame();

    assert.ok(
      (await frame.evaluate(() => document.body.innerHTML)).includes("ERROR"),
    );
  });

  // An empty list is what a source says when it has nothing to report. Kept
  // as a slot it made the union non-empty, so the overlay mounted with
  // nothing in it and stayed there for the reader to dismiss by hand.
  it("shows nothing for a source that reports no problems", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", [], "a");
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("takes an empty list as the source having nothing left", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["boom"], "a");
    });
    await overlayFrame();

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", [], "a");
    });
    await waitForNoOverlay(page);

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("leaves no empty overlay behind when the last real source clears", async () => {
    await start();
    await page.goto(hotApp.url);

    const state = await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["real problem"], "a");
      globalThis.overlayB.showProblems("warnings", [], "b");
      globalThis.overlayA.clear("a");

      const shared = globalThis.__webpack_dev_middleware_hot_overlay_state__;

      return {
        pageIndex: shared.pageIndex,
        currentProblems: shared.currentProblems,
        attached: Boolean(shared.frame && shared.frame.parentNode),
      };
    });

    // Before, `b`'s empty slot kept the union alive: the card stayed on the
    // page showing only its dismiss hint, on page `-1`.
    assert.strictEqual(state.attached, false);
    assert.strictEqual(state.currentProblems, null);
    assert.strictEqual(state.pageIndex, 0);
    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });

  it("takes one of webpack's problems as it comes", async () => {
    await start();
    await page.goto(hotApp.url);

    // A server that sends error objects to the browser rather than formatting
    // them first has nothing to convert — which is the whole of what
    // webpack-dev-server had to write for itself.
    await page.evaluate(() => {
      globalThis.overlayA.showProblems(
        "errors",
        [
          {
            moduleName: "babel-loader!./src/app.js",
            loc: "3:11",
            message: "Unexpected token",
            stack: ["  at parse (babel)"],
          },
        ],
        "a",
      );
    });

    const frame = await overlayFrame();
    const text = await frame.evaluate(() => document.body.textContent);

    assert.ok(text.includes("./src/app.js"));
    assert.ok(text.includes("babel-loader!./src/app.js"));
    assert.ok(text.includes("3:11"));
    assert.ok(text.includes("Unexpected token"));
    assert.ok(text.includes("at parse (babel)"));
  });

  it("mixes problems and plain messages in one set", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems(
        "errors",
        ["a plain message", { moduleName: "./src/b.js", message: "an object" }],
        "a",
      );
    });

    const frame = await overlayFrame();

    assert.ok(
      (await frame.evaluate(() => document.body.textContent)).includes("1 / 2"),
    );
  });

  // A stack frame carries more than webpack's own relative paths, and the
  // reference has to be recognized before it can be clicked.
  it("recognizes absolute, Windows and file:// references", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      // A reference is only offered for opening when an endpoint can serve it.
      globalThis.overlayA.default({ openEditorEndpoint: "/__open-editor" });
      globalThis.overlayA.showProblems(
        "errors",
        [
          [
            "Boom",
            "    at one (/home/me/src/app.js:3:1)",
            "    at two (C:\\work\\src\\app.js:4:2)",
            "    at three (file:///home/me/src/other.js:5:3)",
            "    at four (./src/relative.js:6:4)",
          ].join("\n"),
        ],
        "a",
      );
    });

    const frame = await overlayFrame();
    const opened = await frame.evaluate(() =>
      [...document.querySelectorAll("[data-open-file]")].map((el) =>
        el.getAttribute("data-open-file"),
      ),
    );

    assert.deepStrictEqual(opened, [
      "/home/me/src/app.js:3:1",
      "C:\\work\\src\\app.js:4:2",
      "file:///home/me/src/other.js:5:3",
      "./src/relative.js:6:4",
    ]);
  });

  it("keeps a stack frame on its own one line", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.default({ openEditorEndpoint: "/__open-editor" });
      globalThis.overlayA.showProblems(
        "errors",
        [
          [
            "Boom",
            "    at one (/home/me/src/app.js:3:1)",
            "    at two (/home/me/src/b.js:4:2) and then some",
          ].join("\n"),
        ],
        "a",
      );
    });

    const frame = await overlayFrame();
    // The message element rather than the whole card: the dismiss hint is a
    // sibling, and its text runs onto the last line without one between them.
    const lines = await frame.evaluate(() => {
      const card = document.getElementById(
        "webpack-dev-middleware-hot-overlay-card",
      );
      const body = [...card.children].find((element) =>
        element.textContent.includes("    at one"),
      );

      return body.textContent
        .split("\n")
        .filter((line) => line.indexOf("    at ") === 0);
    });

    // A reference is styled in place, and what follows it on the line — the
    // closing bracket of a frame, and anything after — stays with it. The
    // replacement used to end in a newline, which was invisible while only
    // webpack's own end-of-line header matched and broke every frame once
    // more than that did.
    assert.deepStrictEqual(lines, [
      "    at one (/home/me/src/app.js:3:1)",
      "    at two (/home/me/src/b.js:4:2) and then some",
    ]);
  });

  it("leaves a url's path to the url", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.default({ openEditorEndpoint: "/__open-editor" });
      globalThis.overlayA.showProblems(
        "errors",
        ["See https://example.test/docs/app.js for more"],
        "a",
      );
    });

    const frame = await overlayFrame();

    // The `/docs/app.js` of a url is part of the url, which `linkify` makes
    // clickable — offering to open it in an editor would be nonsense.
    assert.strictEqual(
      await frame.evaluate(
        () => document.querySelectorAll("[data-open-file]").length,
      ),
      0,
    );
    assert.strictEqual(
      await frame.evaluate(() =>
        document.querySelector("a").getAttribute("href"),
      ),
      "https://example.test/docs/app.js",
    );
  });

  it("offers nothing for a frame no editor can open", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.default({ openEditorEndpoint: "/__open-editor" });
      globalThis.overlayA.showProblems(
        "errors",
        [
          [
            "Boom",
            "    at ./src/app.js:1:1",
            "    at __webpack_require__ (/app/webpack/runtime/require.js:12:3)",
          ].join("\n"),
        ],
        "a",
      );
    });

    const frame = await overlayFrame();

    // Webpack's generated runtime is emitted code with no file behind it, and
    // it reaches here as an absolute path, which a reference now matches — so
    // without the line being skipped it would be offered for opening and the
    // endpoint asked for something it cannot do.
    assert.deepStrictEqual(
      await frame.evaluate(() =>
        [...document.querySelectorAll("[data-open-file]")].map((el) =>
          el.getAttribute("data-open-file"),
        ),
      ),
      ["./src/app.js:1:1"],
    );
  });

  it("dismisses on Escape pressed inside the overlay frame", async () => {
    await start();
    await page.goto(hotApp.url);

    await page.evaluate(() => {
      globalThis.overlayA.showProblems("errors", ["dismiss me"], "a");
    });

    const frame = await overlayFrame();

    // Clicking inside the card moves focus into the frame, so the keydown
    // lands on the frame's own listener rather than the host page's.
    await clickInFrame(page, frame, `#${CARD_ID}`);
    await page.keyboard.press("Escape");

    await waitForNoOverlay(page);

    assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
  });
});
