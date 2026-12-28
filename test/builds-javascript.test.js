import { buildsJavaScript } from "../src/utils";

/**
 * @param {Record<string, EXPECTED_ANY>} methods what the module answers
 * @returns {EXPECTED_ANY} a module
 */
function moduleWith(methods) {
  return { type: "asset/resource", ...methods };
}

/**
 * @param {EXPECTED_ANY[]} origins modules importing it
 * @returns {EXPECTED_ANY} a module graph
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
 * @returns {EXPECTED_ANY} a script module
 */
function scriptImporter() {
  return { type: "javascript/auto", getSourceTypes: () => SCRIPT };
}

describe("buildsJavaScript", () => {
  // Rspack's modules have no source types to read.
  it("counts a module without source types as a script", () => {
    expect(buildsJavaScript({}, graphOf())).toBe(true);
  });

  it("reads fresh source types first", () => {
    const module = moduleWith({
      getSourceTypes: () => SCRIPT,
      getReferencedSourceTypes: () => NO_SCRIPT,
    });

    expect(buildsJavaScript(module, graphOf())).toBe(false);
  });

  // Webpack 5.108 and later: fresh types are left out when the module's
  // own are fresh, so its importers say nothing more.
  it("trusts a module's own types when fresh ones are not needed", () => {
    const module = moduleWith({
      getSourceTypes: () => NO_SCRIPT,
      getSourceBasicTypes: () => NO_SCRIPT,
      getReferencedSourceTypes: () => undefined,
    });

    expect(buildsJavaScript(module, graphOf([scriptImporter()]))).toBe(false);
  });

  it("counts a shared module's own type as a script", () => {
    const module = moduleWith({
      getSourceTypes: () => new Set(["consume-shared"]),
    });

    expect(buildsJavaScript(module, graphOf())).toBe(true);
  });

  // Before webpack 5.108 a rebuild can keep stale types.
  it("counts a module a script imports as a script", () => {
    const module = moduleWith({ getSourceTypes: () => NO_SCRIPT });

    expect(buildsJavaScript(module, graphOf([scriptImporter()]))).toBe(true);
  });

  it("does not count a module only stylesheets or entries import", () => {
    const module = moduleWith({ getSourceTypes: () => NO_SCRIPT });
    const stylesheet = {
      type: "css",
      getSourceTypes: () => new Set(["css", "javascript"]),
    };

    expect(buildsJavaScript(module, graphOf([null, stylesheet]))).toBe(false);
  });
});
