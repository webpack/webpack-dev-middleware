import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import { memorize } from "../../src/utils.js";

describe("memorize", () => {
  it("should call the function once per key", () => {
    const fn = mock.fn((value) => `${value}!`);
    const memoized = memorize(fn);

    assert.strictEqual(memoized("a"), "a!");
    assert.strictEqual(memoized("a"), "a!");

    assert.strictEqual(fn.mock.callCount(), 1);
  });

  it("should apply the callback to the value it stores", () => {
    const memoized = memorize(
      (value) => value,
      undefined,
      (value) => `${value}-mapped`,
    );

    assert.strictEqual(memoized("a"), "a-mapped");
    assert.strictEqual(memoized("a"), "a-mapped");
  });

  it("should not grow past the cache limit", () => {
    const cache = new Map();
    const memoized = memorize((value) => value, { cache, maxSize: 3 });

    for (let i = 0; i < 100; i++) {
      memoized(`key-${i}`);
    }

    // Without a limit this cache would hold every key the process ever saw;
    // these are keyed by request data, so that grows with traffic.
    assert.ok(cache.size <= 3);
  });

  for (const maxSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`should reject the '${maxSize}' cache limit`, () => {
      assert.throws(
        () => memorize((value) => value, { maxSize }),
        /must be a positive integer/,
      );
    });
  }

  it("should bring a cache that is already over the limit back down", () => {
    const cache = new Map([
      ["a", { data: "a" }],
      ["b", { data: "b" }],
      ["c", { data: "c" }],
    ]);
    const memoized = memorize((value) => value, { cache, maxSize: 2 });

    memoized("d");

    assert.deepStrictEqual([...cache.keys()], ["c", "d"]);
  });

  it("should evict the least recently used key", () => {
    const fn = mock.fn((value) => value);
    const cache = new Map();
    const memoized = memorize(fn, { cache, maxSize: 2 });

    memoized("a");
    memoized("b");
    // Reading "a" makes "b" the least recently used one.
    memoized("a");
    memoized("c");

    assert.deepStrictEqual([...cache.keys()], ["a", "c"]);

    // "a" survived, so it is still a hit; "b" was evicted and recomputes.
    fn.mock.resetCalls();
    memoized("a");
    assert.strictEqual(fn.mock.callCount(), 0);

    memoized("b");
    assert.strictEqual(fn.mock.callCount(), 1);
  });
});
