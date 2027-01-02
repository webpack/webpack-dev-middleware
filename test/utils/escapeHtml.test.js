import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { escapeHtml } from "../../src/utils.js";

describe("escapeHtml", () => {
  it("should work", () => {
    assert.strictEqual(escapeHtml(""), "");
    assert.strictEqual(escapeHtml("test"), "test");
    assert.strictEqual(
      escapeHtml("\"&'<>test"),
      "&quot;&amp;&#39;&lt;&gt;test",
    );
    assert.strictEqual(
      escapeHtml("\"&'test<>"),
      "&quot;&amp;&#39;test&lt;&gt;",
    );
    assert.strictEqual(
      escapeHtml("test\"&'<>"),
      "test&quot;&amp;&#39;&lt;&gt;",
    );
  });
});
