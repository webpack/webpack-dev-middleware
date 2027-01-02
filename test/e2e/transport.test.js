import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import collectConsole from "../helpers/console-collector";
import {
  OVERLAY_ID,
  acceptedApp,
  closeE2e,
  unacceptedApp,
  waitForAppText,
  waitForNoOverlay,
  waitForOverlay,
} from "../helpers/e2e";
import createHotApp from "../helpers/hot-app";
import runBrowser from "../helpers/run-browser";

// Everything below is the same story over each transport. The client and the
// server agree on which one through matching options, and nothing above them
// is supposed to be able to tell the difference — which is exactly the claim
// worth testing rather than assuming.
for (const transport of ["sse", "ws"]) {
  describe(`hot client over ${transport} (browser)`, () => {
    let hotApp;
    let browser;
    let page;

    afterEach(async () => {
      ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
    });

    it("connects and applies a hot update", async () => {
      hotApp = await createHotApp({ transport, code: acceptedApp("v1") });
      ({ page, browser } = await runBrowser());
      const console_ = collectConsole(page);

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");
      await console_.waitFor("connected");

      // A marker that survives HMR but not a navigation, so the update below
      // is proved to have been applied rather than reloaded into place.
      await page.evaluate(() => {
        globalThis.notReloaded = true;
      });

      hotApp.edit(acceptedApp("v2"));
      await waitForAppText(page, "v2");

      assert.strictEqual(
        await page.evaluate(() => globalThis.notReloaded),
        true,
      );
    });

    it("falls back to a reload when the update cannot be applied", async () => {
      hotApp = await createHotApp({ transport, code: unacceptedApp("v1") });
      ({ page, browser } = await runBrowser());

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");

      await page.evaluate(() => {
        globalThis.notReloaded = true;
      });

      hotApp.edit(unacceptedApp("v2"));
      await waitForAppText(page, "v2");

      // Nothing accepted the update, so the page went round again.
      assert.strictEqual(
        await page.evaluate(() => globalThis.notReloaded),
        undefined,
      );
    });

    it("shows a build error in the overlay and clears it on recovery", async () => {
      hotApp = await createHotApp({ transport, code: acceptedApp("v1") });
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

      // Recovering from a broken build cannot be applied hot, so the page
      // reloads — wait for it to settle before reading the DOM, or the query
      // races the navigation.
      hotApp.edit(acceptedApp("v2"));
      await waitForAppText(page, "v2");
      await waitForNoOverlay(page);

      assert.strictEqual(await page.$(`#${OVERLAY_ID}`), null);
    });

    it("reconnects after the server restarts", async () => {
      hotApp = await createHotApp({
        transport,
        query: "?timeout=1000",
        code: acceptedApp("v1"),
        // Heartbeats faster than the shortened timeout, so the inactivity
        // watchdog does not churn disconnect/reconnect cycles mid-test.
        hot: { heartbeat: 300 },
      });
      ({ page, browser } = await runBrowser());
      const console_ = collectConsole(page);

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");
      await console_.waitFor("connected");

      // Rebuilt while the server is down, so the update can only have arrived
      // through the catch-up sync a reconnected client is sent. Restarting
      // has to hand the new server to the transport again — a WebSocket
      // upgrade is answered by the server, not by the middleware.
      await hotApp.stopHttp();

      const rebuilt = hotApp.nextBuild();

      hotApp.edit(acceptedApp("v2"));
      await rebuilt;
      await hotApp.startHttp();

      await waitForAppText(page, "v2");

      assert.ok(
        (
          await page.evaluate(() => document.getElementById("app").textContent)
        ).includes("v2"),
      );
    });

    // `path` as parts rather than a finished url: the page resolves what it
    // was not told, which is the only place the rest is known. Worth running
    // over both transports because they do not share a scheme — an
    // `EventSource` pointed at `ws://` never connects, and neither does a
    // `WebSocket` pointed at `http://` — so a connection at all proves the
    // parts were resolved onto the right one. `0.0.0.0` is the part that
    // matters: it is what a server listening on every interface reports, and
    // it is not an address a page can connect to, so the page's own host has
    // to stand in.
    it("resolves a path given as parts against the page", async () => {
      hotApp = await createHotApp({
        transport,
        bare: true,
        // A path of the server's own as well, so the part the spec leaves out
        // is one the client's default would get wrong.
        hot: {
          path: "/custom-hmr",
          // Padded on purpose: the spec reaches the client as json in a query,
          // and a check on its first character would miss one with a space in
          // front of it — the object would then be used as the path itself.
          client: { url: { hostname: "0.0.0.0" } },
        },
        code: acceptedApp("v1"),
      });
      ({ page, browser } = await runBrowser());
      const console_ = collectConsole(page);

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");
      await console_.waitFor("connected");

      // Connected, and the connection carries a build, so it resolved to
      // somewhere this server is actually listening.
      hotApp.edit(acceptedApp("v2"));
      await waitForAppText(page, "v2");

      assert.strictEqual(
        await page.evaluate(() => document.getElementById("app").textContent),
        "v2",
      );
    });

    it("catches a client up on what it missed while it was away", async () => {
      hotApp = await createHotApp({ transport, code: acceptedApp("v1") });
      ({ page, browser } = await runBrowser());

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");

      // Broken before the page is opened, so the overlay can only come from
      // the catch-up a newly connected client is sent.
      hotApp.edit("broken before connecting {{{");
      await page.reload();

      const frame = await waitForOverlay(page);

      assert.ok(
        (await frame.evaluate(() => document.body.textContent)).includes(
          "Module parse failed",
        ),
      );
    });
  });
}

// Someone else's client transport, named by `hot.client.transport`: the
// runtime has to use it in place of its own, not next to it.
describe("a client transport of someone else's (browser)", () => {
  let hotApp;
  let browser;
  let page;

  afterEach(async () => {
    ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
  });

  it("is the one the page connects with", async () => {
    hotApp = await createHotApp({
      transport: "ws",
      bare: true,
      hot: {
        client: {
          transport: path.resolve(
            __dirname,
            "../fixtures/custom-client-transport.js",
          ),
        },
      },
      code: acceptedApp("v1"),
    });
    ({ page, browser } = await runBrowser());
    const console_ = collectConsole(page);

    await page.goto(hotApp.url);
    await waitForAppText(page, "v1");
    await console_.waitFor("connected");

    assert.ok(
      (
        await page.evaluate(() => globalThis.__customClientTransportUrl__)
      ).includes("/__webpack_hmr"),
    );

    await page.evaluate(() => {
      globalThis.notReloaded = true;
    });

    hotApp.edit(acceptedApp("v2"));
    await waitForAppText(page, "v2");

    assert.strictEqual(await page.evaluate(() => globalThis.notReloaded), true);
  });
});

// What `@pmmmwh/react-refresh-webpack-plugin` does through webpack-dev-server's
// `client/socket`: take the connection the runtime holds and listen to the raw
// messages on it, alongside the runtime rather than through it.
for (const transport of ["sse", "ws"]) {
  describe(`the connection the runtime holds, over ${transport} (browser)`, () => {
    let hotApp;
    let browser;
    let page;

    afterEach(async () => {
      ({ browser, app: hotApp } = await closeE2e(browser, hotApp));
    });

    it("can be listened to by tooling next to the runtime", async () => {
      const socketModule = JSON.stringify(
        path.resolve(__dirname, "../../client-src/socket.js"),
      );
      const listener = `
        import { client } from ${socketModule};

        globalThis.__rawMessages = [];

        const listen = () => {
          if (!client) {
            setTimeout(listen, 10);
            return;
          }

          client.client.addEventListener("message", (event) => {
            if (event.data !== "\u{1F493}") {
              globalThis.__rawMessages.push(JSON.parse(event.data).action);
            }
          });
        };

        listen();
      `;

      // The client entry from source, which the listener imports from too —
      // one copy of the module, as there is in a real bundle.
      hotApp = await createHotApp({
        transport,
        files: { "listener.js": listener },
        code: `require("./listener.js");\n${acceptedApp("v1")}`,
      });
      ({ page, browser } = await runBrowser());
      const console_ = collectConsole(page);

      await page.goto(hotApp.url);
      await waitForAppText(page, "v1");
      await console_.waitFor("connected");

      hotApp.edit(`require("./listener.js");\n${acceptedApp("v2")}`);
      await waitForAppText(page, "v2");

      await page.waitForFunction(() =>
        globalThis.__rawMessages.includes("built"),
      );

      assert.ok(
        (await page.evaluate(() => globalThis.__rawMessages)).includes(
          "building",
        ),
      );
    });
  });
}
