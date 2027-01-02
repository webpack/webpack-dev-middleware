import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { log, setLogLevel, setLogName } from "../client-src/utils/log.js";

/**
 * Replace the console methods the logger writes to, and hand back what each was
 * called with.
 * @returns {Record<string, ReturnType<typeof mock.fn>>} the spies, by method
 */
function spyOnConsole() {
  /** @type {Record<string, ReturnType<typeof mock.fn>>} */
  const spies = {};

  for (const method of [
    "error",
    "warn",
    "info",
    "log",
    "group",
    "groupCollapsed",
    "groupEnd",
  ]) {
    spies[method] = mock.method(console, method, () => {});
  }

  return spies;
}

describe("the client's console logger", () => {
  /** @type {Record<string, ReturnType<typeof mock.fn>>} */
  let spies;

  beforeEach(() => {
    spies = spyOnConsole();
    setLogLevel("info");
    setLogName();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it("labels a message with the logger's name", () => {
    log.info("connected");

    assert.deepStrictEqual(spies.info.mock.calls[0].arguments, [
      "[webpack-dev-middleware] connected",
    ]);
  });

  it("labels what is not a string without joining it to one", () => {
    const value = { a: 1 };

    log.error(value, "and more");

    assert.deepStrictEqual(spies.error.mock.calls[0].arguments, [
      "[webpack-dev-middleware]",
      value,
      "and more",
    ]);
  });

  it("keeps the arguments after the message as they were", () => {
    log.warn("trouble", 1, "two");

    assert.deepStrictEqual(spies.warn.mock.calls[0].arguments, [
      "[webpack-dev-middleware] trouble",
      1,
      "two",
    ]);
  });

  it("says the name it was given", () => {
    setLogName("my-server");
    log.info("connected");

    assert.deepStrictEqual(spies.info.mock.calls[0].arguments, [
      "[my-server] connected",
    ]);

    setLogName();
    log.info("connected");

    assert.deepStrictEqual(spies.info.mock.calls.at(-1).arguments, [
      "[webpack-dev-middleware] connected",
    ]);
  });

  describe("levels", () => {
    // What each level lets through, which is webpack's own table: a level
    // shows what is as severe as it, and everything more so.
    const cases = [
      ["none", []],
      [false, []],
      ["error", ["error"]],
      ["warn", ["error", "warn"]],
      ["info", ["error", "warn", "info"]],
      ["log", ["error", "warn", "info", "log"]],
      [true, ["error", "warn", "info", "log"]],
      ["verbose", ["error", "warn", "info", "log"]],
    ];

    for (const [level, shown] of cases) {
      it(`${JSON.stringify(level)} shows ${JSON.stringify(shown)}`, () => {
        setLogLevel(level);

        for (const method of ["error", "warn", "info", "log"]) {
          log[method]("message");
        }

        for (const method of ["error", "warn", "info", "log"]) {
          assert.strictEqual(
            spies[method].mock.callCount(),
            shown.includes(method) ? 1 : 0,
          );
        }
      });
    }

    it("shows everything for a level it does not know", () => {
      setLogLevel("nonsense");
      log.log("message");

      assert.strictEqual(spies.log.mock.callCount(), 1);
    });
  });

  describe("groups", () => {
    it("opens one collapsed, and closes it", () => {
      setLogLevel("log");
      log.groupCollapsed("title");
      log.groupEnd();

      assert.deepStrictEqual(spies.groupCollapsed.mock.calls[0].arguments, [
        "[webpack-dev-middleware] title",
      ]);
      assert.strictEqual(spies.groupEnd.mock.callCount(), 1);
    });

    it("opens one that is not collapsed at verbose", () => {
      setLogLevel("verbose");
      log.groupCollapsed("title");

      assert.deepStrictEqual(spies.group.mock.calls[0].arguments, [
        "[webpack-dev-middleware] title",
      ]);
      assert.strictEqual(spies.groupCollapsed.mock.callCount(), 0);
    });

    it("says nothing below the level that shows them", () => {
      setLogLevel("info");
      log.groupCollapsed("title");
      log.groupEnd();

      assert.strictEqual(spies.groupCollapsed.mock.callCount(), 0);
      assert.strictEqual(spies.group.mock.callCount(), 0);
      assert.strictEqual(spies.groupEnd.mock.callCount(), 0);
    });

    it("falls back to a plain line where the console cannot group", () => {
      setLogLevel("log");

      const { groupCollapsed, group, groupEnd } = console;

      /* eslint-disable no-console -- the console is what changes */
      // @ts-expect-error -- a console without grouping, as a minimal one is
      console.groupCollapsed = undefined;
      // @ts-expect-error -- ditto
      console.group = undefined;
      // @ts-expect-error -- ditto
      console.groupEnd = undefined;

      try {
        log.groupCollapsed("title");
        log.groupEnd();

        assert.deepStrictEqual(spies.log.mock.calls[0].arguments, [
          "[webpack-dev-middleware] title",
        ]);
      } finally {
        console.groupCollapsed = groupCollapsed;
        console.group = group;
        console.groupEnd = groupEnd;
      }
      /* eslint-enable no-console */
    });
  });
});
