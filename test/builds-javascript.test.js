import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildsJavaScript } from "../src/utils";

/**
 * @param {Record<string, unknown>} methods what the module answers
 * @returns {Record<string, unknown>} a module
 */
function moduleWith(methods) {
  return { type: "asset/resource", ...methods };
}

/**
 * @param {Record<string, unknown>[]} origins modules importing it
 * @returns {Record<string, unknown>} a module graph
 */
function graphOf(origins = []) {
  return {
    getIncomingConnections: () =>
      origins.map((originModule) => ({ originModule })),
  };
}

const NO_SCRIPT = new Set(["asset", "asset-url"]);
const SCRIPT = new Set(["javascript"]);

/**
 * @returns {Record<string, unknown>} a script module
 */
function scriptImporter() {
  return { type: "javascript/auto", getSourceTypes: () => SCRIPT };
}

describe("buildsJavaScript", () => {
  // Rspack's modules have no source types to read.
  it("counts a module without source types as a script", () => {
    assert.strictEqual(buildsJavaScript({}, graphOf()), true);
  });

  it("reads fresh source types first", () => {
    const module = moduleWith({
      getSourceTypes: () => SCRIPT,
      getReferencedSourceTypes: () => NO_SCRIPT,
    });

    assert.strictEqual(buildsJavaScript(module, graphOf()), false);
  });

  // Webpack 5.108 and later: fresh types are left out when the module's
  // own are fresh, so its importers say nothing more.
  it("trusts a module's own types when fresh ones are not needed", () => {
    const module = moduleWith({
      getSourceTypes: () => NO_SCRIPT,
      getSourceBasicTypes: () => NO_SCRIPT,
      getReferencedSourceTypes: () => undefined,
    });

    assert.strictEqual(
      buildsJavaScript(module, graphOf([scriptImporter()])),
      false,
    );
  });

  it("counts a shared module's own type as a script", () => {
    const module = moduleWith({
      getSourceTypes: () => new Set(["consume-shared"]),
    });

    assert.strictEqual(buildsJavaScript(module, graphOf()), true);
  });

  // Before webpack 5.108 a rebuild can keep stale types.
  it("counts a module a script imports as a script", () => {
    const module = moduleWith({ getSourceTypes: () => NO_SCRIPT });

    assert.strictEqual(
      buildsJavaScript(module, graphOf([scriptImporter()])),
      true,
    );
  });

  it("does not count a module only stylesheets or entries import", () => {
    const module = moduleWith({ getSourceTypes: () => NO_SCRIPT });
    const stylesheet = {
      type: "css",
      getSourceTypes: () => new Set(["css", "javascript"]),
    };

    assert.strictEqual(
      buildsJavaScript(module, graphOf([null, stylesheet])),
      false,
    );
  });
});
