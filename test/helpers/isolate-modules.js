/* global jest */

const path = require("node:path");

const CLIENT_SRC = path.resolve(__dirname, "../../client-src");

/**
 * Run a function that loads fresh copies of the hot client's modules.
 * @param {() => void} fn function
 * @returns {void}
 */
module.exports = (fn) => {
  // Jest keeps modules in a registry of its own instead of in `require.cache`
  if (typeof jest !== "undefined") {
    jest.isolateModules(fn);

    return;
  }

  for (const id of Object.keys(require.cache)) {
    if (id.startsWith(CLIENT_SRC)) {
      delete require.cache[id];
    }
  }

  fn();
};
