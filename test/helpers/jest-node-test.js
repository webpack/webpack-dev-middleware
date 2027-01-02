/* global jest */

// Runs the tests, which are written for `node:test`, under Jest on Node.js 20 (mapped in
// `jest.config.js`). Only what the tests use is provided, and snapshots are not compared: Node.js 20
// has none, the newer versions check them.

const assert = require("node:assert/strict");

/**
 * @param {import("jest-mock").MockInstance} jestMock mock of Jest
 * @returns {import("jest-mock").MockInstance} the same mock, with the `mock` property of `node:test`
 */
function adapt(jestMock) {
  const mockOfNodeTest = {
    get calls() {
      // Arrays of Jest have another prototype than the ones of a test
      return Array.from(jestMock.mock.calls, (args) => ({
        arguments: [...args],
      }));
    },
    callCount: () => jestMock.mock.calls.length,
    resetCalls: () => jestMock.mockClear(),
    restore: () => jestMock.mockRestore(),
  };

  return new Proxy(jestMock, {
    get: (target, name) =>
      name === "mock" ? mockOfNodeTest : Reflect.get(target, name),
  });
}

const mock = {
  fn: (implementation) => adapt(jest.fn(implementation)),
  method: (object, name, implementation) => {
    const spy = jest.spyOn(object, name);

    if (implementation) spy.mockImplementation(implementation);

    return adapt(spy);
  },
  restoreAll: () => jest.restoreAllMocks(),
  timers: {
    enable: () => jest.useFakeTimers(),
    tick: (milliseconds) => jest.advanceTimersByTime(milliseconds),
    reset: () => jest.useRealTimers(),
  },
};

const context = { assert: { ...assert, snapshot: () => {} } };

/**
 * Jest takes a function with a parameter as callback-style, `node:test` one with two parameters.
 * @param {(t: Record<string, unknown>, done?: (error?: Error) => void) => void | Promise<void>} fn test or hook
 * @returns {(done?: (error?: Error) => void) => void | Promise<void>} the same for Jest
 */
const adaptCallback = (fn) =>
  fn.length > 1 ? (done) => fn(context, done) : () => fn(context);

module.exports = {
  after: (fn) => globalThis.afterAll(adaptCallback(fn)),
  afterEach: (fn) => globalThis.afterEach(adaptCallback(fn)),
  before: (fn) => globalThis.beforeAll(adaptCallback(fn)),
  beforeEach: (fn) => globalThis.beforeEach(adaptCallback(fn)),
  describe: globalThis.describe,
  it: (name, fn) => globalThis.it(name, adaptCallback(fn)),
  mock,
};
