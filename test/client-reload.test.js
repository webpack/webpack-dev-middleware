// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_OBJECT */

/**
 * Stand in for the page. The module registers its listeners when it is first
 * imported, so this has to be in place before the import — hence the
 * `isolateModules` dance in each case below.
 * @param {string=} protocol what `location.protocol` reports
 * @returns {EXPECTED_OBJECT} the fake window and what it recorded
 */
function fakeWindow(protocol = "http:") {
  /** @type {Record<string, (() => void)[]>} */
  const listeners = {};
  const reload = jest.fn();

  /** @type {EXPECTED_OBJECT} */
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
 * @returns {EXPECTED_OBJECT} a freshly imported copy of the module
 */
function loadModule() {
  /** @type {EXPECTED_OBJECT} */
  let loaded;

  jest.isolateModules(() => {
    loaded = require("../client-src/utils/reload.js");
  });

  return loaded;
}

describe("reloadPage", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete globalThis.window;
  });

  it("reloads straight away when nothing is going on", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    reloadPage();

    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("holds a reload while the page looks like it is leaving", () => {
    const page = fakeWindow();
    const { default: reloadPage, isUnloading } = loadModule();

    page.emit("beforeunload");

    expect(isUnloading()).toBe(true);

    reloadPage();

    // Reloading a page the browser is already leaving is pointless at best.
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("performs the held reload when the navigation was cancelled", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    page.emit("beforeunload");
    reloadPage();

    // The page is still here, so it was a cancelled navigation — the update it
    // asked for is still wanted, and nothing else would ask again until the
    // next rebuild.
    jest.advanceTimersByTime(1000);

    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("drops a held reload once the page really goes", () => {
    const page = fakeWindow();
    const { default: reloadPage } = loadModule();

    page.emit("beforeunload");
    reloadPage();
    page.emit("pagehide");
    jest.advanceTimersByTime(10000);

    expect(page.reload).not.toHaveBeenCalled();
  });

  it("drops a held reload when the page comes back from the cache", () => {
    const page = fakeWindow();
    const { default: reloadPage, isUnloading } = loadModule();

    page.emit("beforeunload");
    reloadPage();
    // Restored from the back/forward cache: it is showing its own state again,
    // so a reload held from before the navigation is stale.
    page.emit("pageshow");
    jest.advanceTimersByTime(10000);

    expect(isUnloading()).toBe(false);
    expect(page.reload).not.toHaveBeenCalled();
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

    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("reloads an ancestor when this frame has no url of its own", () => {
    const page = fakeWindow("about:");
    const { default: reloadPage } = loadModule();
    const top = { location: { protocol: "https:", reload: jest.fn() } };

    /** @type {EXPECTED_OBJECT} */ (top).parent = top;
    globalThis.window.parent = top;

    reloadPage();

    // Reloading `about:blank` would lose the app entirely.
    expect(page.reload).not.toHaveBeenCalled();
    expect(top.location.reload).toHaveBeenCalledTimes(1);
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

    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});

/**
 * Stand in for `BroadcastChannel`, recording each channel it opens.
 * @returns {EXPECTED_OBJECT} the fake class and the channels it opened
 */
function fakeBroadcastChannel() {
  /** @type {EXPECTED_OBJECT[]} */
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

    /** @param {EXPECTED_OBJECT} data message */
    postMessage(data) {
      this.posted.push(data);
    }

    close() {
      this.closed = true;
    }
  }

  globalThis.BroadcastChannel = /** @type {EXPECTED_OBJECT} */ (
    FakeBroadcastChannel
  );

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

    expect(channels).toHaveLength(1);
    expect(channels[0].name).toBe("webpack-dev-middleware:reload");
    expect(channels[0].posted).toStrictEqual(["reload"]);
    expect(channels[0].closed).toBe(true);
  });

  it("warns once when the browser has no channel to post on", () => {
    delete globalThis.BroadcastChannel;

    /** @type {EXPECTED_OBJECT} */
    let reloadPage;
    /** @type {EXPECTED_OBJECT} */
    let log;

    // One registry, so the logger spied on is the one the module uses.
    jest.isolateModules(() => {
      ({ log } = require("../client-src/utils/log.js"));
      ({ default: reloadPage } = require("../client-src/utils/reload.js"));
    });

    const warn = jest.spyOn(log, "warn").mockImplementation(() => {});

    reloadPage();
    reloadPage();

    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });

  it("reloads the page when a worker asks and the page reloads on updates", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "reload" });

    expect(channels[0].name).toBe("webpack-dev-middleware:reload");
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("leaves the page alone when its client never reloads", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => false);
    channels[0].onmessage({ data: "reload" });

    expect(page.reload).not.toHaveBeenCalled();
  });

  it("ignores messages that are not a reload", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();
    const { listenForWorkerReloads } = loadModule();

    listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "something else" });

    expect(page.reload).not.toHaveBeenCalled();
  });

  it("listens once however many clients the page runs", () => {
    fakeWindow();
    const { channels } = fakeBroadcastChannel();

    loadModule().listenForWorkerReloads(() => true);
    loadModule().listenForWorkerReloads(() => true);

    expect(channels).toHaveLength(1);
  });

  it("reloads when a later client would, though the first would not", () => {
    const page = fakeWindow();
    const { channels } = fakeBroadcastChannel();

    loadModule().listenForWorkerReloads(() => false);
    loadModule().listenForWorkerReloads(() => true);
    channels[0].onmessage({ data: "reload" });

    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a channel to listen on", () => {
    fakeWindow();
    delete globalThis.BroadcastChannel;

    expect(() => loadModule().listenForWorkerReloads(() => true)).not.toThrow();
  });
});
