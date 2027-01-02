import assert from "node:assert/strict";
import { describe, it } from "node:test";

import withToken from "../client-src/utils/with-token";

describe("putting the token on the endpoint", () => {
  it("leaves the path alone when there is no token", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr", undefined),
      "/__webpack_hmr",
    );
    assert.strictEqual(withToken("/__webpack_hmr", ""), "/__webpack_hmr");
  });

  it("adds a query to a path that has none", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr", "abc"),
      "/__webpack_hmr?token=abc",
    );
  });

  it("joins a query the path already carries", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr?name=main", "abc"),
      "/__webpack_hmr?name=main&token=abc",
    );
  });

  // The one that made this a function rather than a concatenation: appending
  // would leave two `token` parameters, and the endpoint reads the first — so
  // the token configured here would be the one ignored.
  it("replaces a token the path already carries", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr?token=stale", "fresh"),
      "/__webpack_hmr?token=fresh",
    );
    assert.strictEqual(
      withToken("/__webpack_hmr?token=a&token=b", "fresh"),
      "/__webpack_hmr?token=fresh",
    );
  });

  it("keeps the query ahead of a fragment, rather than inside it", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr#frag", "abc"),
      "/__webpack_hmr?token=abc#frag",
    );
    assert.strictEqual(
      withToken("/__webpack_hmr?name=main#frag", "abc"),
      "/__webpack_hmr?name=main&token=abc#frag",
    );
  });

  it("keeps an absolute url absolute", () => {
    assert.strictEqual(
      withToken("ws://127.0.0.1:8080/__webpack_hmr", "abc"),
      "ws://127.0.0.1:8080/__webpack_hmr?token=abc",
    );
    assert.strictEqual(
      withToken("//127.0.0.1:8080/__webpack_hmr", "abc"),
      "//127.0.0.1:8080/__webpack_hmr?token=abc",
    );
  });

  it("keeps a relative path relative", () => {
    // `URL` would have needed a base and returned an absolute url for this.
    assert.strictEqual(
      withToken("__webpack_hmr", "abc"),
      "__webpack_hmr?token=abc",
    );
  });

  it("escapes a token that needs it", () => {
    assert.strictEqual(
      withToken("/__webpack_hmr", "a b&c=d"),
      "/__webpack_hmr?token=a+b%26c%3Dd",
    );
  });
});
