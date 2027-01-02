import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import webpack from "webpack";

import middleware from "../src";

const run = promisify(execFile);

const APP = `console.log("Hey.");

if (import.meta.webpackHot) {
  import.meta.webpackHot.accept();
}
`;

const CLIENT = path.resolve(__dirname, "../client/index.js");

// A module of someone else's that re-exports the client and hands it the query
// written after its own name, as webpack-dev-server's `client/index.js` does.
const STAND_IN = `/* global __resourceQuery */
var inBrowser = typeof self !== "undefined";

if (inBrowser) {
  self.__webpack_dev_middleware_client_query__ = __resourceQuery;
}

module.exports = require(${JSON.stringify(CLIENT)});
`;

/**
 * Build the app the way the middleware serves it, and write it out.
 * @param {string | string[]} target webpack target
 * @param {(dir: string) => Record<string, unknown>} hot the `hot` option, given the app's directory
 * @param {(dir: string) => Record<string, unknown>=} entry the entry, given the app's directory
 * @returns {Promise<{ errors: string[], bundle: string, close: () => void }>} what was built, and where
 */
async function build(target, hot, entry) {
  const dir = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "wdm-universal-"),
  );

  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  /** @type {Record<string, unknown>} */
  let instance;
  // The watcher, closed before the directory it watches can be removed.
  const closeWatcher = () =>
    instance
      ? new Promise((resolve) => {
          instance.close(resolve);
        })
      : Promise.resolve();

  try {
    fs.writeFileSync(path.join(dir, "app.js"), APP);
    fs.writeFileSync(path.join(dir, "stand-in.js"), STAND_IN);

    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: dir,
      entry: entry ? entry(dir) : "./app.js",
      target,
      output: { path: path.join(dir, "dist") },
      infrastructureLogging: { level: "none" },
      stats: "none",
    });

    instance = middleware(compiler, { hot: hot(dir), writeToDisk: true });

    await new Promise((resolve) => {
      instance.waitUntilValid(resolve);
    });

    const errors = instance.context.stats
      .toJson({ all: false, errors: true })
      .errors.map(
        (/** @type {Record<string, unknown>} */ item) => item.message,
      );

    await closeWatcher();

    return {
      errors,
      bundle: path.join(dir, "dist", "main.mjs"),
      close: remove,
    };
  } catch (error) {
    // Nothing is handed back to clean up after, so it is done here.
    await closeWatcher();
    remove();

    throw error;
  }
}

/** @type {[string, (dir: string) => Record<string, unknown>, ((dir: string) => Record<string, unknown>) | undefined, RegExp][]} */
const CLIENTS = [
  [
    "the client over Server-Sent Events",
    () => ({}),
    undefined,
    /[\\/]client[\\/]+index\.js\?/,
  ],
  [
    "the client over a WebSocket",
    () => ({ transport: "ws" }),
    undefined,
    /[\\/]client[\\/]+index\.js\?/,
  ],
  [
    "the client through a re-export of it",
    () => ({ inject: "none" }),
    (dir) => [`${path.join(dir, "stand-in.js")}?path=/hmr`, "./app.js"],
    /stand-in\.js\?/,
  ],
];

// Both spellings of the target, for each way of adding the client.
const CASES = ["universal", ["web", "node"]].flatMap((target) =>
  CLIENTS.map(([title, hot, entry, client]) => [
    title,
    target,
    hot,
    entry,
    client,
  ]),
);

/**
 * A server runtime's binary from its npm package: in the platform package it
 * depends on until its install script has run, and where that script moves it
 * once it has, as Bun's does. Undefined where there is none for this machine.
 * @param {"deno" | "bun"} name the runtime
 * @returns {string | undefined} the binary
 */
function runtimeBinary(name) {
  const { arch, platform } = process;
  const exe = platform === "win32" ? ".exe" : "";
  const candidates =
    name === "deno"
      ? [
          `@deno/${platform}-${arch}${platform === "linux" ? "-glibc" : ""}/deno${exe}`,
          `deno/deno${exe}`,
        ]
      : [
          `@oven/bun-${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "aarch64" : arch}/bin/bun${exe}`,
          "bun/bin/bun.exe",
        ];

  for (const candidate of candidates) {
    try {
      const binary = require.resolve(candidate);

      // Bun's package ships a stand-in script there until its install script
      // has put the binary in its place.
      if (fs.statSync(binary).size > 1024 * 1024) {
        return binary;
      }
    } catch {
      // Not installed here; try the next place.
    }
  }

  return undefined;
}

// Where a universal build runs on a server. Deno and Bun both have `self`,
// which Node does not, so the client has to tell them from a browser by other
// means. Deno runs without permissions: reaching for the network would fail.
/** @type {[string, string | undefined, string[]][]} */
const RUNTIMES = [
  ["Node", process.execPath, []],
  ["Deno", runtimeBinary("deno"), ["run", "--quiet"]],
  ["Bun", runtimeBinary("bun"), []],
];

// A universal build is one bundle for a browser and for a server. The client is
// in it for the browser — see `e2e/universal-target.test.js` — and on a server
// it has to stay out of the way: no error, nothing said, nothing left running.
for (const [name, binary, args] of RUNTIMES) {
  describe(`a universal build, run in ${name}`, () => {
    for (const [title, target, hot, entry, client] of CASES) {
      it(`runs ${title} quietly, built for ${JSON.stringify(target)}`, async () => {
        const { errors, bundle, close } = await build(target, hot, entry);

        try {
          // Installed for every platform CI runs on, so a missing one fails.
          assert.notStrictEqual(binary, undefined);
          assert.deepStrictEqual(errors, []);
          // Not vacuous: the client is in what runs.
          assert.match(fs.readFileSync(bundle, "utf8"), client);

          // Rejects on an exit code other than 0, and on a process still
          // running — a connection, a timer — after the timeout.
          const { stdout, stderr } = await run(
            /** @type {string} */ (binary),
            [...args, bundle],
            { timeout: 20000, env: { ...process.env, NO_COLOR: "1" } },
          );

          assert.strictEqual(stderr, "");
          assert.strictEqual(stdout, "Hey.\n");
        } finally {
          close();
        }
      });
    }
  });
}
