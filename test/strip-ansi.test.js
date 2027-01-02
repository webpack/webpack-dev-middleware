import assert from "node:assert/strict";
import { describe, it } from "node:test";

import stripAnsi from "../client-src/utils/strip-ansi";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

describe("stripAnsi", () => {
  it("strips color sequences", () => {
    assert.strictEqual(stripAnsi(`${ESC}[31mred${ESC}[39m plain`), "red plain");
  });

  it("strips style and background sequences", () => {
    assert.strictEqual(
      stripAnsi(`${ESC}[1m${ESC}[42mbold-bg${ESC}[0m`),
      "bold-bg",
    );
  });

  it("strips 256-color sequences", () => {
    assert.strictEqual(stripAnsi(`${ESC}[38;5;196mred${ESC}[0m`), "red");
  });

  it("strips cursor and erase sequences", () => {
    assert.strictEqual(stripAnsi(`${ESC}[2K${ESC}[1A${ESC}[2K${ESC}[G`), "");
  });

  it("strips terminal hyperlinks", () => {
    assert.strictEqual(
      stripAnsi(`${ESC}]8;;https://example.com${BEL}link${ESC}]8;;${BEL}`),
      "link",
    );
  });

  it("keeps plain strings untouched", () => {
    assert.strictEqual(stripAnsi("no ansi at all"), "no ansi at all");
  });

  it("strips ansi from a webpack-style error line", () => {
    assert.strictEqual(
      stripAnsi(
        `webpack ${ESC}[1m${ESC}[31mERROR${ESC}[39m${ESC}[22m in ./src/index.js 3:10`,
      ),
      "webpack ERROR in ./src/index.js 3:10",
    );
  });
});
