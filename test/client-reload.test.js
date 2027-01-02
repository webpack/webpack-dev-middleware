const assert = require("node:assert/strict");
const { afterEach, beforeEach, describe, it, mock } = require("node:test");

const isolateModules = require("./helpers/isolate-modules");

/**
 * Stand in for the page. The module registers its listeners when it is first
 * imported, so this has to be in place before the import — hence the
 * `isolateModules` dance in each case below.
 * @param {string=} protocol what `location.protocol` reports
 * @returns {Record<string, unknown>} the fake window and what it recorded
 */
function fakeWindow(protocol = "http:") {
  /** @type {Record<string, (() => void)[]>} */
  const listeners = {};
  const reload = mock.fn();

  /** @type {Record<string, unknown>} */
  const win = {
    addEventListener(type, fn) {
      listeners[type] ||= [];
      listeners[type].push(fn);
    },
    location: { protocol, reload },
  };

  win.parent = win;
  globalThis.window = win;

  return {
    reload,
    /** @param {string} type event type */
    emit(type) {
      for (const fn of listeners[type] || []) {
        fn();
      }
    },
  };
}

/**
 * @returns {Record<string, unknown>} a freshly imported copy of the module
 */
function loadModule() {
  /** @type {Record<string, unknown>} */
  let loaded;

  isolateModules(() => {
    loaded = require("../client-src/utils/reload.js");
  });

  return loaded;
}

describe("reloadPage", () => {
  beforeEach(() => {
    mock.timers.enable();
  });

  afterEach(() => {
    mock.timers.reset();
    delete globalThis.window;
  });

  it("reloads straight away when nothing is going on", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    reloadPage();

    assert.strictEqual(page.reload.mock.callCount(), 1);
  });

  it("holds a reload while the page looks like it is leaving", () => {
    const page = fakeWindow();
    const { default: reloadPage, isUnloading } = loadModule();

    page.emit("beforeunload");

    assert.strictEqual(isUnloading(), true);

    reloadPage();

    // Reloading a page the browser is already leaving is pointless at best.
    assert.strictEqual(page.reload.mock.callCount(), 0);
  });

  it("performs the held reload when the navigation was cancelled", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    page.emit("beforeunload");
    reloadPage();

    // The page is still here, so it was a cancelled navigation — the update it
    // asked for is still wanted, and nothing else would ask again until the
    // next rebuild.
    mock.timers.tick(1000);

    assert.strictEqual(page.reload.mock.callCount(), 1);
  });

  it("drops a held reload once the page really goes", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    page.emit("beforeunload");
    reloadPage();
    page.emit("pagehide");
    mock.timers.tick(10000);

    assert.strictEqual(page.reload.mock.callCount(), 0);
  });

  it("drops a held reload when the page comes back from the cache", () => {
    const page = fakeWindow();
    const { default: reloadPage, isUnloading } = loadModule();

    page.emit("beforeunload");
    reloadPage();
    // Restored from the back/forward cache: it is showing its own state again,
    // so a reload held from before the navigation is stale.
    page.emit("pageshow");
    mock.timers.tick(10000);

    assert.strictEqual(isUnloading(), false);
    assert.strictEqual(page.reload.mock.callCount(), 0);
  });

  it("stops blocking updates after the page comes back", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    page.emit("beforeunload");
    page.emit("pagehide");
    // Without `pageshow` clearing it, the flag left set by navigating away
    // would block every later update for the life of the script.
    page.emit("pageshow");

    reloadPage();

    assert.strictEqual(page.reload.mock.callCount(), 1);
  });

  it("reloads an ancestor when this frame has no url of its own", () => {
    const page = fakeWindow("about:");
    const { default: reloadPage } = loadModule();
    const top = { location: { protocol: "https:", reload: mock.fn() } };

    top.parent = top;
    globalThis.window.parent = top;

    reloadPage();

    // Reloading `about:blank` would lose the app entirely.
    assert.strictEqual(page.reload.mock.callCount(), 0);
    assert.strictEqual(top.location.reload.mock.callCount(), 1);
  });

  it("settles for this frame when an ancestor cannot be read", () => {
    const page = fakeWindow("about:");
    const { default: reloadPage } = loadModule();

    Object.defineProperty(globalThis.window, "parent", {
      get() {
        throw new Error("cross-origin");
      },
    });

    reloadPage();

    assert.strictEqual(page.reload.mock.callCount(), 1);
  });
});

/**
 * Stand in for `BroadcastChannel`, recording each channel it opens.
 * @returns {Record<string, unknown>} the fake class and the channels it opened
 */
function fakeBroadcastChannel() {
  /** @type {Record<string, unknown>[]} */
  const channels = [];

  class FakeBroadcastChannel {
    /** @param {string} name channel name */
    constructor(name) {
      this.name = name;
      this.posted = [];
      this.closed = false;
      this.onmessage = null;
      channels.push(this);
    }

    /** @param {Record<string, unknown>} data message */
    postMessage(data) {
      this.posted.push(data);
    }

    close() {
      this.closed = true;
    }
  }

  globalThis.BroadcastChannel = FakeBroadcastChannel;

  return { channels };
}

describe("a worker asking the page to reload", () => {
  const { BroadcastChannel } = globalThis;

  afterEach(() => {
    globalThis.BroadcastChannel = BroadcastChannel;
    delete globalThis.window;
  });

  it("posts to the page instead of reloading itself", () => {
    const { channels } = fakeBroadcastChannel();
    const { default: reloadPage } = loadModule();

    reloadPage();

    assert.strictEqual(channels.length, 1);
    assert.strictEqual(channels[0].name, "webpack-dev-middleware:reload");
    assert.deepStrictEqual(channels[0].posted, ["reload"]);
    assert.strictEqual(channels[0].closed, true);
  });

  it("warns once when the browser has no channel to post on", () => {
    delete globalThis.BroadcastChannel;

    /** @type {Record<string, unknown>} */
    let reloadPage;
    /** @type {Record<string, unknown>} */
    let log;

    // One registry, so the logger spied on is the one the module uses.
    isolateModules(() => {
      ({ log } = require("../client-src/utils/log.js"));
      ({ default: reloadPage } = require("../client-src/utils/reload.js"));
    });

    const warn = mock.method(log, "warn", () => {});

    reloadPage();
    reloadPage();

    assert.strictEqual(warn.mock.callCount(), 1);

    warn.mock.restore();
  });

  it("reloads the page when a worker asks and the page reloads on updates", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "reload" });

    assert.strictEqual(channels[0].name, "webpack-dev-middleware:reload");
    assert.strictEqual(page.reload.mock.callCount(), 1);
  });

  it("leaves the page alone when its client never reloads", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => false);
    channels[0].onmessage({ data: "reload" });

    assert.strictEqual(page.reload.mock.callCount(), 0);
  });

  it("ignores messages that are not a reload", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "something else" });

    assert.strictEqual(page.reload.mock.callCount(), 0);
  });

  it("listens once however many clients the page runs", () => {
    fakeWindow();
    const { channels } = fakeBroadcastChannel();

    loadModule().listenForWorkerReloads(() => true);
    loadModule().listenForWorkerReloads(() => true);

    assert.strictEqual(channels.length, 1);
  });

  it("reloads when a later client would, though the first would not", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();

    loadModule().listenForWorkerReloads(() => false);
    loadModule().listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "reload" });

    assert.strictEqual(page.reload.mock.callCount(), 1);
  });

  it("does nothing without a channel to listen on", () => {
    fakeWindow();
    delete globalThis.BroadcastChannel;

    assert.doesNotThrow(() => loadModule().listenForWorkerReloads(() => true));
  });
});
