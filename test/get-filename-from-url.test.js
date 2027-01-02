import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, mock } from "node:test";

import { Volume, createFsFromVolume } from "memfs";

import { getFilenameFromUrl } from "../src/middleware";

const OUTPUT = path.resolve("/out");

/**
 * A compilation as `getFilenameFromUrl` reads it, over an in-memory output.
 * @param {Record<string, string>} files files in the output, by relative path
 * @param {Record<string, unknown>=} overrides what differs
 * @returns {import("webpack").Compilation} compilation
 */
function createCompilation(files, overrides = {}) {
  const fs = createFsFromVolume(new Volume());

  fs.mkdirSync(OUTPUT, { recursive: true });

  for (const [name, content] of Object.entries(files)) {
    const filename = path.join(OUTPUT, name);

    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, content);
  }

  return {
    options: { output: { publicPath: "/" } },
    outputOptions: { path: OUTPUT },
    getPath: mock.fn((/** @type {string} */ value) => value),
    assetsInfo: new Map(),
    compiler: { outputFileSystem: fs },
    ...overrides,
  };
}

/**
 * @param {import("webpack").Compilation} compilation compilation
 * @param {Record<string, unknown>=} options middleware options
 * @returns {Record<string, unknown>} context
 */
function createContext(compilation, options = {}) {
  return { options, stats: { compilation } };
}

describe("getFilenameFromUrl", () => {
  it("templates a compilation's paths once, not on every request", async () => {
    const compilation = createCompilation({ "main.js": "main" });
    const context = createContext(compilation);

    for (let i = 0; i < 3; i++) {
      const found = await getFilenameFromUrl(context, "/main.js");

      assert.strictEqual(found && found.filename, path.join(OUTPUT, "main.js"));
    }

    // One for the public path, one for the output path.
    assert.strictEqual(compilation.getPath.mock.callCount(), 2);
  });

  it("templates them again for the next compilation", async () => {
    const first = createCompilation({ "main.js": "main" });
    const second = createCompilation({ "main.js": "main" });

    await getFilenameFromUrl(createContext(first), "/main.js");
    await getFilenameFromUrl(createContext(second), "/main.js");

    assert.strictEqual(first.getPath.mock.callCount(), 2);
    assert.strictEqual(second.getPath.mock.callCount(), 2);
  });

  it("skips a compilation whose paths cannot be templated", async () => {
    const compilation = createCompilation(
      { "main.js": "main" },
      {
        getPath: mock.fn(() => {
          throw new Error("no such template");
        }),
      },
    );
    const context = createContext(compilation);

    assert.strictEqual(
      await getFilenameFromUrl(context, "/main.js"),
      undefined,
    );
    assert.strictEqual(
      await getFilenameFromUrl(context, "/main.js"),
      undefined,
    );
    // The failure is remembered as well.
    assert.strictEqual(compilation.getPath.mock.callCount(), 1);
  });

  it("serves a directory's index, looking into an index that is a directory", async () => {
    const compilation = createCompilation({
      "docs/index.html": "docs",
      "nested/index.html/index.html": "nested",
    });
    const context = createContext(compilation);

    assert.strictEqual(
      (await getFilenameFromUrl(context, "/docs/"))?.filename,
      path.join(OUTPUT, "docs/index.html"),
    );
    assert.strictEqual(
      (await getFilenameFromUrl(context, "/docs"))?.filename,
      path.join(OUTPUT, "docs/index.html"),
    );
    assert.strictEqual(
      (await getFilenameFromUrl(context, "/nested/"))?.filename,
      path.join(OUTPUT, "nested/index.html/index.html"),
    );
  });

  it("serves no index when `index` is false", async () => {
    const context = createContext(
      createCompilation({ "docs/index.html": "docs" }),
      { index: false },
    );

    assert.strictEqual(await getFilenameFromUrl(context, "/docs/"), undefined);
    assert.strictEqual(await getFilenameFromUrl(context, "/docs"), undefined);
  });

  it("serves the index `index` names", async () => {
    const context = createContext(
      createCompilation({ "docs/start.html": "docs" }),
      { index: "start.html" },
    );

    assert.strictEqual(
      (await getFilenameFromUrl(context, "/docs/"))?.filename,
      path.join(OUTPUT, "docs/start.html"),
    );
  });

  it("reads whether an asset is immutable from its info", async () => {
    const compilation = createCompilation({
      "main.js": "main",
      "other.js": "other",
    });

    compilation.assetsInfo.set("main.js", { immutable: true });

    const context = createContext(compilation);

    assert.strictEqual(
      (await getFilenameFromUrl(context, "/main.js"))?.extra.immutable,
      true,
    );
    assert.strictEqual(
      (await getFilenameFromUrl(context, "/other.js"))?.extra.immutable,
      undefined,
    );
  });

  it("calls an asset mutable when there is no asset info", async () => {
    const context = createContext(
      createCompilation({ "main.js": "main" }, { assetsInfo: undefined }),
    );

    assert.strictEqual(
      (await getFilenameFromUrl(context, "/main.js"))?.extra.immutable,
      false,
    );
  });

  it("refuses a null byte", async () => {
    const context = createContext(createCompilation({ "main.js": "main" }));

    await assert.rejects(getFilenameFromUrl(context, "/main%00.js"), {
      message: "Bad Request",
    });
  });

  it("passes on an error reading the output other than a missing file", async () => {
    const compilation = createCompilation({ "main.js": "main" });
    const error = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });

    compilation.compiler.outputFileSystem = {
      stat: (
        /** @type {string} */ _filename,
        /** @type {(error: Error) => void} */ callback,
      ) => callback(error),
    };

    await assert.rejects(
      getFilenameFromUrl(createContext(compilation), "/main.js"),
      (thrown) => thrown === error,
    );
  });
});
