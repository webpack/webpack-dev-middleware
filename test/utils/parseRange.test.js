import { parseRange } from "../../src/utils.js";

describe("parseRange", () => {
  it("should return -2 for a malformed header", () => {
    expect(parseRange(200, "malformed")).toBe(-2);
    expect(parseRange(200, "bytes=0")).toBe(-2);
    expect(parseRange(200, "bytes=a-b")).toBe(-2);
    expect(parseRange(200, "bytes=1.5-2")).toBe(-2);
    expect(parseRange(200, "bytes=-")).toBe(-2);
  });

  it("should return -1 when no range can be satisfied", () => {
    expect(parseRange(200, "bytes=500-600")).toBe(-1);
    expect(parseRange(200, "bytes=500-20")).toBe(-1);
    expect(parseRange(200, "bytes=500-600,700-800")).toBe(-1);
  });

  it("should parse a range", () => {
    expect(parseRange(1000, "bytes=0-499")).toEqual([{ start: 0, end: 499 }]);
    expect(parseRange(1000, "bytes= 40 - 80 ")).toEqual([
      { start: 40, end: 80 },
    ]);
  });

  it("should clamp the end to the size", () => {
    expect(parseRange(200, "bytes=0-1000")).toEqual([{ start: 0, end: 199 }]);
  });

  it("should parse open-ended and suffix ranges", () => {
    expect(parseRange(1000, "bytes=400-")).toEqual([{ start: 400, end: 999 }]);
    expect(parseRange(1000, "bytes=-400")).toEqual([{ start: 600, end: 999 }]);
    expect(parseRange(100, "bytes=-400")).toBe(-1);
  });

  it("should skip unsatisfiable ranges", () => {
    expect(parseRange(200, "bytes=500-600,0-10")).toEqual([
      { start: 0, end: 10 },
    ]);
  });

  it("should keep every range without combine", () => {
    expect(parseRange(1000, "bytes=0-10,5-20,100-200")).toEqual([
      { start: 0, end: 10 },
      { start: 5, end: 20 },
      { start: 100, end: 200 },
    ]);
  });

  it("should merge overlapping and adjacent ranges with combine", () => {
    expect(
      parseRange(150, "bytes=0-4,90-99,5-75,100-199,101-102", {
        combine: true,
      }),
    ).toEqual([
      { start: 0, end: 75 },
      { start: 90, end: 149 },
    ]);
  });

  it("should keep merged ranges in the order they were asked for", () => {
    expect(
      parseRange(1000, "bytes=100-200,400-500,0-300", { combine: true }),
    ).toEqual([
      { start: 0, end: 300 },
      { start: 400, end: 500 },
    ]);
    expect(
      parseRange(1000, "bytes=400-500,0-300,100-200", { combine: true }),
    ).toEqual([
      { start: 400, end: 500 },
      { start: 0, end: 300 },
    ]);
    expect(
      parseRange(1000, "bytes=600-700,0-500,100-200", { combine: true }),
    ).toEqual([
      { start: 600, end: 700 },
      { start: 0, end: 500 },
    ]);
  });
});
