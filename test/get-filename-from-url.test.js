import path from "node:path";

import { Volume, createFsFromVolume } from "memfs";

import { getFilenameFromUrl } from "../src/middleware";

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

const OUTPUT = path.resolve("/out");

/**
 * A compilation as `getFilenameFromUrl` reads it, over an in-memory output.
 * @param {Record<string, string>} files files in the output, by relative path
 * @param {Record<string, EXPECTED_ANY>=} overrides what differs
 * @returns {EXPECTED_ANY} compilation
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
    getPath: jest.fn((/** @type {string} */ value) => value),
    assetsInfo: new Map(),
    compiler: { outputFileSystem: fs },
    ...overrides,
  };
}

/**
 * @param {EXPECTED_ANY} compilation compilation
 * @param {Record<string, EXPECTED_ANY>=} options middleware options
 * @returns {EXPECTED_ANY} context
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

      expect(found && found.filename).toBe(path.join(OUTPUT, "main.js"));
    }

    // One for the public path, one for the output path.
    expect(compilation.getPath).toHaveBeenCalledTimes(2);
  });

  it("templates them again for the next compilation", async () => {
    const first = createCompilation({ "main.js": "main" });
    const second = createCompilation({ "main.js": "main" });

    await getFilenameFromUrl(createContext(first), "/main.js");
    await getFilenameFromUrl(createContext(second), "/main.js");

    expect(first.getPath).toHaveBeenCalledTimes(2);
    expect(second.getPath).toHaveBeenCalledTimes(2);
  });

  it("skips a compilation whose paths cannot be templated", async () => {
    const compilation = createCompilation(
      { "main.js": "main" },
      {
        getPath: jest.fn(() => {
          throw new Error("no such template");
        }),
      },
    );
    const context = createContext(compilation);

    await expect(
      getFilenameFromUrl(context, "/main.js"),
    ).resolves.toBeUndefined();
    await expect(
      getFilenameFromUrl(context, "/main.js"),
    ).resolves.toBeUndefined();
    // The failure is remembered as well.
    expect(compilation.getPath).toHaveBeenCalledTimes(1);
  });

  it("serves a directory's index, looking into an index that is a directory", async () => {
    const compilation = createCompilation({
      "docs/index.html": "docs",
      "nested/index.html/index.html": "nested",
    });
    const context = createContext(compilation);

    expect((await getFilenameFromUrl(context, "/docs/"))?.filename).toBe(
      path.join(OUTPUT, "docs/index.html"),
    );
    expect((await getFilenameFromUrl(context, "/docs"))?.filename).toBe(
      path.join(OUTPUT, "docs/index.html"),
    );
    expect((await getFilenameFromUrl(context, "/nested/"))?.filename).toBe(
      path.join(OUTPUT, "nested/index.html/index.html"),
    );
  });

  it("serves no index when `index` is false", async () => {
    const context = createContext(
      createCompilation({ "docs/index.html": "docs" }),
      { index: false },
    );

    await expect(
      getFilenameFromUrl(context, "/docs/"),
    ).resolves.toBeUndefined();
    await expect(getFilenameFromUrl(context, "/docs")).resolves.toBeUndefined();
  });

  it("serves the index `index` names", async () => {
    const context = createContext(
      createCompilation({ "docs/start.html": "docs" }),
      { index: "start.html" },
    );

    expect((await getFilenameFromUrl(context, "/docs/"))?.filename).toBe(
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

    expect(
      (await getFilenameFromUrl(context, "/main.js"))?.extra.immutable,
    ).toBe(true);
    expect(
      (await getFilenameFromUrl(context, "/other.js"))?.extra.immutable,
    ).toBeUndefined();
  });

  it("calls an asset mutable when there is no asset info", async () => {
    const context = createContext(
      createCompilation({ "main.js": "main" }, { assetsInfo: undefined }),
    );

    expect(
      (await getFilenameFromUrl(context, "/main.js"))?.extra.immutable,
    ).toBe(false);
  });

  it("refuses a null byte", async () => {
    const context = createContext(createCompilation({ "main.js": "main" }));

    await expect(getFilenameFromUrl(context, "/main%00.js")).rejects.toThrow(
      "Bad Request",
    );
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

    await expect(
      getFilenameFromUrl(createContext(compilation), "/main.js"),
    ).rejects.toBe(error);
  });
});
