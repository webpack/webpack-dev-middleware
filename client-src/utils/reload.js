// Set while the page is on its way out, so an update that lands mid-navigation
// does not reload the page the browser is already leaving. A `beforeunload` can
// be cancelled — by another listener, or by the user answering "stay" — so the
// flag is released again shortly after, and `pagehide`/`pageshow` settle the
// cases `beforeunload` gets wrong (a page kept in the back/forward cache runs
// the same script again when it comes back).
import { log } from "./log.js";

const UNLOAD_GRACE_PERIOD = 1000;

// Same-origin, so it reaches the page that started the worker — and any other
// tab of the app, whose own workers would fail to apply the update too.
const RELOAD_CHANNEL = "webpack-dev-middleware:reload";
const RELOAD_MESSAGE = "reload";
// Every bundled copy of the client on a page shares one listener.
const LISTENING_KEY = "__webpack_dev_middleware_worker_reloads__";

let unloading = false;
// Said once per worker, not once per failed update.
let warnedNoReload = false;
// A reload asked for while the page looked like it was leaving. Held rather
// than dropped: if the navigation was cancelled the page is staying and still
// wants the update, and nothing would ask again until the next rebuild.
let deferred = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let graceTimer;

/**
 * @returns {boolean} whether the page is on its way out
 */
export function isUnloading() {
  return unloading;
}

/**
 * Reload the page. While it looks like the page is leaving, the reload is held
 * until that turns out to be wrong rather than performed or thrown away.
 * Isolated so tests can stub it — `window.location` is not configurable in
 * modern jsdom.
 */
export default function reloadPage() {
  if (unloading) {
    deferred = true;

    return;
  }

  // A worker has a `location`, but no `reload` on it and no page of its own to
  // reload — only whoever started it can do that, so it asks the page. Without
  // a channel to ask on it says so once rather than throwing, so an update
  // that cannot be applied does not also break the worker.
  if (typeof window === "undefined") {
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(RELOAD_CHANNEL);

      channel.postMessage(RELOAD_MESSAGE);
      channel.close();
      log.info(
        "An update could not be applied in this worker. Asking the page to reload...",
      );
    } else if (!warnedNoReload) {
      warnedNoReload = true;
      log.warn(
        "An update could not be applied and a reload is the fallback, which a worker cannot do to itself. Reload the page that started it.",
      );
    }

    return;
  }

  // In an iframe with no navigable url of its own — `srcdoc`, or a document
  // written into it — reloading would reload `about:blank` and lose the app, so
  // the nearest ancestor that has somewhere to go back to is reloaded instead.
  /** @type {Window} */
  let target = window;

  try {
    while (
      target.location.protocol === "about:" &&
      target.parent &&
      target.parent !== target
    ) {
      target = target.parent;
    }
  } catch {
    // A cross-origin ancestor: its location cannot be read, let alone
    // reloaded. Reloading this frame is the most that is permitted here.
    target = window;
  }

  target.location.reload();
}

/**
 * Reload the page when one of its workers asks to, because an update it could
 * not apply needs the page loaded again.
 * @param {() => boolean} shouldReload whether this page's client reloads when an update cannot be applied
 */
export function listenForWorkerReloads(shouldReload) {
  if (typeof BroadcastChannel !== "function") {
    return;
  }

  const holder = /** @type {Record<string, (() => boolean)[] | undefined>} */ (
    /** @type {unknown} */ (window)
  );
  const existing = holder[LISTENING_KEY];

  // One channel per page, but every client's own mode is kept: the page
  // reloads when any of them would, whatever order the bundles loaded in.
  if (existing) {
    existing.push(shouldReload);

    return;
  }

  const rules = [shouldReload];
  const channel = new BroadcastChannel(RELOAD_CHANNEL);

  holder[LISTENING_KEY] = rules;

  channel.onmessage = (event) => {
    if (event.data === RELOAD_MESSAGE && rules.some((rule) => rule())) {
      log.info("A worker could not apply an update. Reloading...");
      reloadPage();
    }
  };
}

if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("beforeunload", () => {
    unloading = true;

    clearTimeout(graceTimer);

    graceTimer = setTimeout(() => {
      unloading = false;

      if (deferred) {
        deferred = false;
        reloadPage();
      }
    }, UNLOAD_GRACE_PERIOD);
  });

  // The page really is going now, so stop reloading it for good — and drop
  // anything held, or it would fire into a document on its way out.
  window.addEventListener("pagehide", () => {
    clearTimeout(graceTimer);

    unloading = true;
    deferred = false;
  });

  // Restored from the back/forward cache: the same script keeps running, so a
  // flag left set by the navigation away would block every later update. The
  // page is showing its own state again, so a reload held from before that
  // navigation is stale and goes no further.
  window.addEventListener("pageshow", () => {
    clearTimeout(graceTimer);

    unloading = false;
    deferred = false;
  });
}
