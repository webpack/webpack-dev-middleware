import assert from "node:assert/strict";
import { describe, it } from "node:test";

import db from "mime-db";
// The dependency this replaced, kept as a development one so the replacement
// can be held to it rather than to a list someone wrote out by hand.
import mimeTypes from "mime-types";

import { createMimeTypes } from "../src/utils";

const mime = createMimeTypes();

// `mime-types` is `mime-db` plus a table and a scoring rule, and the scoring
// is the part with teeth: a dozen types claim `.mp4`, and which one wins
// decides the `Content-Type` a browser is handed. Rather than trust a port of
// it, every extension `mime-db` knows is asked of both.
const EXTENSIONS = [
  ...new Set(
    Object.values(db).flatMap(
      (entry) => /** @type {readonly string[]} */ (entry.extensions) || [],
    ),
  ),
].toSorted();

describe("extension to media type", () => {
  it("knows about as many extensions as the database has", () => {
    // A guard on the guard: a table that came out empty would make every
    // assertion below pass against itself.
    assert.ok(EXTENSIONS.length > 1000);
  });

  it("resolves every extension in the database the way `mime-types` does", () => {
    /** @type {string[]} */
    const different = [];

    for (const extension of EXTENSIONS) {
      const ours = mime.lookup(extension);
      const theirs = mimeTypes.lookup(extension);

      if (ours !== theirs) {
        different.push(`${extension}: ${ours} !== ${theirs}`);
      }
    }

    assert.deepStrictEqual(different, []);
  });

  it("builds the same `Content-Type` for every one of them", () => {
    // Where the charset rule lives, which is the half webpack's own copy does
    // not need and so could not be borrowed from.
    /** @type {string[]} */
    const different = [];

    for (const extension of EXTENSIONS) {
      const ours = mime.contentType(extension);
      const theirs = mimeTypes.contentType(extension);

      if (ours !== theirs) {
        different.push(`${extension}: ${ours} !== ${theirs}`);
      }
    }

    assert.deepStrictEqual(different, []);
  });

  it("reads a charset the same way for every type in the database", () => {
    /** @type {string[]} */
    const different = [];

    for (const type of Object.keys(db)) {
      const ours = mime.charset(type);
      const theirs = mimeTypes.charset(type);

      if (ours !== theirs) {
        different.push(`${type}: ${ours} !== ${theirs}`);
      }
    }

    assert.deepStrictEqual(different, []);
  });

  describe("the spellings an extension arrives in", () => {
    for (const [file, expected] of [
      ["js", "text/javascript"],
      [".js", "text/javascript"],
      ["/a/b/c.js", "text/javascript"],
      ["a.b.js", "text/javascript"],
      ["JS", "text/javascript"],
      [".JS", "text/javascript"],
    ]) {
      it(`reads ${JSON.stringify(file)} as ${expected}`, () => {
        assert.strictEqual(mime.lookup(file), expected);
      });
    }

    for (const [file, expected] of [
      ["", false],
      [".", false],
      ["nope", false],
      ["x.nope", false],
    ]) {
      it(`has nothing for ${JSON.stringify(file)}`, () => {
        assert.strictEqual(mime.lookup(file), expected);
      });
    }

    it("has nothing for what is not a string", () => {
      // The call site hands it `path.extname(...)`, but the lookup is reached
      // from `contentType` as well, and `mime-types` answered `false` here.
      for (const value of [undefined, null, 0, {}, []]) {
        assert.strictEqual(mime.lookup(value), false);
        assert.strictEqual(mime.contentType(value), false);
        assert.strictEqual(mime.charset(value), false);
      }
    });
  });

  describe("a Content-Type built from a media type rather than an extension", () => {
    for (const [type, expected] of [
      ["text/html", "text/html; charset=utf-8"],
      ["application/json", "application/json; charset=utf-8"],
      ["image/png", "image/png"],
      // A charset already on it is left alone.
      ["text/html; charset=iso-8859-1", "text/html; charset=iso-8859-1"],
    ]) {
      it(`turns ${JSON.stringify(type)} into ${JSON.stringify(expected)}`, () => {
        assert.strictEqual(mime.contentType(type), expected);
      });
    }
  });

  // The option used to be applied by writing into the table `mime-types`
  // exports, which every consumer in the process shares: two instances
  // accumulated into one map, and anything else requiring `mime-types` saw
  // whatever a middleware had registered.
  describe("the mimeTypes option", () => {
    it("takes an extension the database does not know", () => {
      const custom = createMimeTypes({ mycustom: "text/x-custom" });

      assert.strictEqual(custom.lookup("mycustom"), "text/x-custom");
      assert.strictEqual(custom.lookup(".mycustom"), "text/x-custom");
      assert.strictEqual(
        custom.contentType(".mycustom"),
        "text/x-custom; charset=utf-8",
      );
    });

    it("takes precedence over an extension it does know", () => {
      const custom = createMimeTypes({ js: "text/x-mine" });

      assert.strictEqual(custom.lookup(".js"), "text/x-mine");
    });

    it("belongs to the instance that was given it", () => {
      const a = createMimeTypes({ shared: "text/from-a" });
      const b = createMimeTypes({ shared: "text/from-b" });
      const none = createMimeTypes();

      assert.strictEqual(a.lookup("shared"), "text/from-a");
      assert.strictEqual(b.lookup("shared"), "text/from-b");
      assert.strictEqual(none.lookup("shared"), false);
    });

    it("leaves the database alone", () => {
      createMimeTypes({ js: "text/x-mine" });

      // Not through the instance that registered it: the table every other
      // instance reads.
      assert.strictEqual(createMimeTypes().lookup(".js"), "text/javascript");
      assert.strictEqual(mimeTypes.lookup(".js"), "text/javascript");
    });

    it("is read once, when the middleware is built", () => {
      // The option used to be spread into a table at construction, so the
      // object a caller passed stopped mattering afterwards — and two
      // instances handed the same object could not reach each other through
      // it. Held live, both would have changed.
      const option = { aaa: "text/first" };
      const instance = createMimeTypes(option);

      option.aaa = "text/mutated";
      /** @type {Record<string, string>} */ (option).bbb = "text/added-later";

      assert.strictEqual(instance.lookup("aaa"), "text/first");
      assert.strictEqual(instance.lookup("bbb"), false);
    });

    it("does not read an inherited property as a registered type", () => {
      // `{}` carries `constructor` and `toString` from its prototype, and an
      // extension by either name would otherwise resolve to a function.
      const custom = createMimeTypes({ js: "text/x-mine" });

      assert.strictEqual(custom.lookup("constructor"), false);
      assert.strictEqual(custom.lookup("toString"), false);
    });
  });
});
