/* global __webpack_hash__ */

import getHot from "./utils/get-hot.js";
import { log } from "./utils/log.js";
import reloadPage from "./utils/reload.js";

const HMR_DOCS_URL = "https://webpack.js.org/concepts/hot-module-replacement/";

/** @type {string | undefined} */
let lastHash;
// Name of the compilation this runtime belongs to, locked on the first event
// whose hash matches `__webpack_hash__` (e.g. the `sync` sent on connect).
/** @type {string | undefined} */
let ownName;
/** @type {Record<string, number>} */
const failureStatuses = { abort: 1, fail: 1 };
// Handlers that threw while applying an update, each as the modules whose
// renewal replaces or re-runs it: the module itself, or for an accept
// handler both the accepting module and the dependency it accepts. Ids are
// strings: the runtime reports one module's id as a number or a string.
/** @type {string[][]} */
let failedHandlers = [];
/** @type {string[][]} */
let failedNow = [];
let loggedRuntimeMissing = false;

/** @type {webpack.ApplyOptions} */
const applyOptions = {
  ignoreUnaccepted: true,
  ignoreDeclined: true,
  ignoreErrored: true,
  onUnaccepted(event) {
    log.warn(
      `Ignored an update to unaccepted module ${event.chain.join(" -> ")}`,
    );
  },
  onDeclined(event) {
    log.warn(
      `Ignored an update to declined module ${event.chain.join(" -> ")}`,
    );
  },
  onErrored(event) {
    log.error(event.error);
    log.warn(
      `Ignored an error while updating module ${event.moduleId} (${event.type})`,
    );
    failedNow.push(
      event.type === "accept-errored" ||
        event.type === "accept-error-handler-errored"
        ? [String(event.moduleId), String(event.dependencyId)]
        : [String(event.moduleId)],
    );
  },
};

/**
 * @param {string=} hash latest webpack compilation hash
 * @returns {boolean} true when the current bundle matches the latest hash
 */
function upToDate(hash) {
  if (hash) lastHash = hash;
  return lastHash === __webpack_hash__;
}

/**
 * Whether a payload is this page's bundle's rather than a sibling's, for a
 * multi-compiler whose client was given no `name`: learned from the first
 * payload whose hash is the page's own (the `sync` sent on connect).
 * @param {string=} name compilation name the payload belongs to
 * @param {string=} hash its hash
 * @returns {boolean | undefined} whether it is, or undefined when not yet known
 */
export function isOwnBundle(name, hash) {
  if (!name) {
    return true;
  }

  if (ownName === undefined && hash === __webpack_hash__) {
    ownName = name;
  }

  return ownName === undefined ? undefined : name === ownName;
}

/**
 * @param {string} hash latest hash from the SSE payload
 * @param {{ reload?: boolean, runtimeLeftOut?: boolean }} options client options
 * @param {string=} name compilation name the payload belongs to
 */
export default function applyUpdate(hash, options, name) {
  // MultiCompiler: a sibling bundle's hash would poison `lastHash` and end
  // in "Cannot find update" plus a spurious full reload.
  if (isOwnBundle(name, hash) === false) {
    return;
  }

  const hot = getHot();

  if (!hot) {
    // Logged (once) instead of thrown: this runs inside the SSE message
    // handler, whose catch would mislabel a throw as an invalid message.
    if (!loggedRuntimeMissing) {
      loggedRuntimeMissing = true;
      log.error(
        "[HMR] Hot Module Replacement is disabled. " +
          "Add HotModuleReplacementPlugin to the webpack configuration.",
      );
    }

    // The project's own mode leaves the runtime out on purpose, so a page whose
    // url asks for `"hmr"` anyway has asked for something the bundle cannot do.
    // `"hmr"` falls back to loading the page when an update cannot be applied,
    // and without this the page would stay on code the build has replaced. A
    // runtime that is missing from a project that did want one is a mistake,
    // and is reported above rather than papered over with a reload.
    if (options.reload && options.runtimeLeftOut && !upToDate(hash)) {
      reloadPage();
    }

    return;
  }

  const { reload } = options;

  /**
   * Trigger a full page reload when HMR cannot apply the update.
   */
  const performReload = () => {
    if (reload) {
      log.warn("Reloading page");
      reloadPage();
    }
  };

  /**
   * @param {Error} err error
   */
  const handleError = (err) => {
    // `hot.check()` rejecting while the runtime is already in `abort`/`fail`
    // is a webpack-internal state the browser suite cannot stage.
    /* istanbul ignore next -- @preserve */
    if (hot.status() in failureStatuses) {
      log.warn("Cannot check for update (Full reload needed)");
      log.warn(err.stack || err.message);
      performReload();
      return;
    }
    log.warn(`Update check failed: ${err.stack || err.message}`);
    // The check meant to replace an update whose handlers threw failed, so
    // that error stays in the app: reload as the errored update would have.
    if (failedHandlers.length > 0) {
      performReload();
    }
  };

  /**
   * @param {(string | number)[]} updatedModules ids of modules that were attempted to update
   * @param {(string | number)[] | null | undefined} renewedModules ids of modules that were successfully renewed
   */
  const logUpdates = (updatedModules, renewedModules) => {
    const unacceptedModules = updatedModules.filter(
      (moduleId) => !renewedModules || renewedModules.indexOf(moduleId) === -1,
    );

    if (unacceptedModules.length > 0) {
      log.warn(
        "The following modules couldn't be hot updated: " +
          "(Full reload needed)\n" +
          "This is usually because the modules which have changed " +
          "(and their parents) do not know how to hot reload themselves. " +
          `See ${HMR_DOCS_URL} for more details.`,
      );
      for (const moduleId of unacceptedModules) {
        log.warn(` - ${moduleId}`);
      }
      performReload();
      return;
    }

    // An applied update that renews nothing: webpack does not produce one
    // from an edit, so there is no build to drive this from.
    /* istanbul ignore next -- @preserve */
    if (!renewedModules || renewedModules.length === 0) {
      log.info("Nothing hot updated.");
    } else {
      log.info(`Hot updated ${renewedModules.length} modules.`);
      // Detail as a collapsed group, visible from the "log" level up.
      log.groupCollapsed("Updated modules:");
      for (const moduleId of renewedModules) {
        log.log(` - ${moduleId}`);
      }
      log.groupEnd();
    }

    if (upToDate()) {
      log.info("App is up to date.");
    }
  };

  /**
   * Ask webpack for the next chunk of HMR updates and apply them.
   */
  const check = () => {
    hot
      .check(false)
      .then((updatedModules) => {
        if (!updatedModules) {
          // A sibling bundle's event that raced the connect-time lock — the
          // missing manifest is expected, not a reason to reload.
          if (name && ownName !== undefined && name !== ownName) {
            return undefined;
          }

          log.warn("Cannot find update (Full reload needed)");
          log.warn("(Probably because of restarting the server)");
          performReload();
          return undefined;
        }

        failedNow = [];
        return hot.apply(applyOptions).then((renewedModules) => {
          const renewed = (renewedModules || []).map(String);
          failedHandlers = failedHandlers
            .filter((ids) => ids.every((id) => renewed.indexOf(id) === -1))
            .concat(failedNow);
          if (!upToDate()) {
            // A newer build waits, and applying it re-runs the handlers that
            // threw: an update from a build with errors is fixed this way.
            check();
          } else if (failedHandlers.length > 0 && reload) {
            // An error thrown inside an accept handler leaves the app in an
            // undefined state — fall back to a full page reload.
            performReload();
            return;
          }
          logUpdates(updatedModules, renewedModules);
        });
      })
      .catch(handleError);
  };

  if (!upToDate(hash) && hot.status() === "idle") {
    log.info("Checking for updates on the server...");
    check();
  }
}
