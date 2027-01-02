import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseRange } from "../../src/utils.js";

describe("parseRange", () => {
  it("should return -2 for a malformed header", () => {
    assert.strictEqual(parseRange(200, "malformed"), -2);
    assert.strictEqual(parseRange(200, "bytes=0"), -2);
    assert.strictEqual(parseRange(200, "bytes=a-b"), -2);
    assert.strictEqual(parseRange(200, "bytes=1.5-2"), -2);
    assert.strictEqual(parseRange(200, "bytes=-"), -2);
  });

  it("should return -1 when no range can be satisfied", () => {
    assert.strictEqual(parseRange(200, "bytes=500-600"), -1);
    assert.strictEqual(parseRange(200, "bytes=500-20"), -1);
    assert.strictEqual(parseRange(200, "bytes=500-600,700-800"), -1);
  });

  it("should parse a range", () => {
    assert.deepStrictEqual(parseRange(1000, "bytes=0-499"), [
      { start: 0, end: 499 },
    ]);
    assert.deepStrictEqual(parseRange(1000, "bytes= 40 - 80 "), [
      { start: 40, end: 80 },
    ]);
  });

  it("should clamp the end to the size", () => {
    assert.deepStrictEqual(parseRange(200, "bytes=0-1000"), [
      { start: 0, end: 199 },
    ]);
  });

  it("should parse open-ended and suffix ranges", () => {
    assert.deepStrictEqual(parseRange(1000, "bytes=400-"), [
      { start: 400, end: 999 },
    ]);
    assert.deepStrictEqual(parseRange(1000, "bytes=-400"), [
      { start: 600, end: 999 },
    ]);
    assert.strictEqual(parseRange(100, "bytes=-400"), -1);
  });

  it("should skip unsatisfiable ranges", () => {
    assert.deepStrictEqual(parseRange(200, "bytes=500-600,0-10"), [
      { start: 0, end: 10 },
    ]);
  });

  it("should keep every range without combine", () => {
    assert.deepStrictEqual(parseRange(1000, "bytes=0-10,5-20,100-200"), [
      { start: 0, end: 10 },
      { start: 5, end: 20 },
      { start: 100, end: 200 },
    ]);
  });

  it("should merge overlapping and adjacent ranges with combine", () => {
    assert.deepStrictEqual(
      parseRange(150, "bytes=0-4,90-99,5-75,100-199,101-102", {
        combine: true,
      }),
      [
        { start: 0, end: 75 },
        { start: 90, end: 149 },
      ],
    );
  });

  it("should keep merged ranges in the order they were asked for", () => {
    assert.deepStrictEqual(
      parseRange(1000, "bytes=100-200,400-500,0-300", { combine: true }),
      [
        { start: 0, end: 300 },
        { start: 400, end: 500 },
      ],
    );
    assert.deepStrictEqual(
      parseRange(1000, "bytes=400-500,0-300,100-200", { combine: true }),
      [
        { start: 400, end: 500 },
        { start: 0, end: 300 },
      ],
    );
    assert.deepStrictEqual(
      parseRange(1000, "bytes=600-700,0-500,100-200", { combine: true }),
      [
        { start: 600, end: 700 },
        { start: 0, end: 500 },
      ],
    );
  });
});
