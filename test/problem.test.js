import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatProblem,
  problemBody,
  problemLine,
  problemLocation,
} from "../client-src/problem";

// What a problem reads as. The middleware formats its own payloads on the
// server, so these are for a server that sends webpack's error objects to the
// browser instead — and the two have to agree, or the same build reads
// differently depending on who formatted it.
describe("where a problem happened", () => {
  it("names the module and the position in it", () => {
    assert.strictEqual(
      problemLocation({ moduleName: "./src/app.js", loc: "3:0" }),
      "./src/app.js 3:0",
    );
  });

  it("puts the module first and the loaders that built it after", () => {
    // `moduleName` is the whole request when loaders were involved, and the
    // chain reads as noise where the file is what matters.
    assert.strictEqual(
      problemLocation({
        moduleName: "babel-loader!./src/app.js",
        loc: "1:5",
      }),
      "./src/app.js (babel-loader!./src/app.js) 1:5",
    );
  });

  it("names the file as well, when webpack named a different one", () => {
    assert.strictEqual(
      problemLocation({ moduleName: "./src/app.js", file: "./src/other.js" }),
      "./src/app.js (./src/other.js)",
    );
  });

  it("does not name the same file twice", () => {
    // Webpack usually names no file at all, and when it does it is often the
    // module itself — appending it either way read as `./app.js (./app.js)`.
    assert.strictEqual(
      problemLocation({ moduleName: "./src/app.js", file: "./src/app.js" }),
      "./src/app.js",
    );
  });

  it("falls back to the file when there is no module", () => {
    assert.strictEqual(
      problemLocation({ file: "./src/app.js" }),
      "./src/app.js",
    );
  });

  it("says nothing when webpack named neither", () => {
    // Not a space, which is what it used to be: the overlay reads the first
    // line as the heading, so a blank one is a heading with nothing in it.
    assert.strictEqual(problemLocation({ loc: "main", message: "Boom" }), "");
    assert.strictEqual(problemLocation({ message: "Boom" }), "");
  });

  it("has nowhere to place a message on its own", () => {
    assert.strictEqual(problemLocation("just a message"), "");
  });
});

describe("what a problem says", () => {
  it("is the message", () => {
    assert.strictEqual(problemBody({ message: "Boom" }), "Boom");
  });

  it("is the string itself, when that is all there is", () => {
    assert.strictEqual(problemBody("Boom"), "Boom");
  });

  it("carries the stack webpack attached", () => {
    assert.strictEqual(
      problemBody({ message: "Boom", stack: ["  at a", "  at b"] }),
      "Boom\r\n  at a\r\n  at b",
    );
  });

  it("ignores frames that are not strings", () => {
    assert.strictEqual(
      problemBody({ message: "Boom", stack: [{ nope: true }, "  at b"] }),
      "Boom\r\n  at b",
    );
  });

  it("has nothing to say for a problem with no message", () => {
    assert.strictEqual(problemBody({ moduleName: "./src/app.js" }), "");
  });
});

describe("a problem as the overlay renders it", () => {
  it("is the location, then what it says", () => {
    assert.strictEqual(
      problemLine({ moduleName: "./src/app.js", loc: "3:0", message: "Boom" }),
      "./src/app.js 3:0\nBoom",
    );
  });

  it("is the message alone when there is no location", () => {
    // The first line is the heading, so an empty one would render a heading
    // with nothing in it and push the message down a line.
    assert.strictEqual(problemLine({ message: "Boom" }), "Boom");
  });

  it("leaves a message that is already a string alone", () => {
    assert.strictEqual(problemLine("Boom"), "Boom");
  });
});

describe("a problem split for a console", () => {
  it("puts the level and the location in the header", () => {
    assert.deepStrictEqual(
      formatProblem("error", {
        moduleName: "./src/app.js",
        loc: "3:0",
        message: "Boom",
      }),
      { header: "ERROR in ./src/app.js 3:0", body: "Boom" },
    );
  });

  it("says WARNING for a warning and ERROR for everything else", () => {
    assert.strictEqual(
      formatProblem("warning", { message: "Careful" }).header,
      "WARNING",
    );
    assert.strictEqual(
      formatProblem("error", { message: "Boom" }).header,
      "ERROR",
    );
  });

  it("leaves the level alone when there is no location to add", () => {
    assert.deepStrictEqual(formatProblem("error", "Boom"), {
      header: "ERROR",
      body: "Boom",
    });
  });
});
