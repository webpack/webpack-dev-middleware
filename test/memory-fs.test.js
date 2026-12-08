import { Volume, createFsFromVolume } from "memfs";

import { createMemoryFileSystem, readMemoryFile } from "../src/memory-fs";

/**
 * @param {import("../src/index.js").OutputFileSystem} fs file system
 * @param {string} file file
 * @param {Buffer | string} data data
 * @returns {Promise<void>} written
 */
function write(fs, file, data) {
  return new Promise((resolve, reject) => {
    fs.writeFile(file, data, (error) => (error ? reject(error) : resolve()));
  });
}

describe("memory file system", () => {
  it("keeps the buffer it is given, and hands it back without a copy", async () => {
    const fs = createMemoryFileSystem();
    const content = Buffer.alloc(100000, 97);

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", content);

    const stats = fs.statSync("/out/a.js");
    const body = readMemoryFile(fs, "/out/a.js", stats);

    expect(stats.size).toBe(content.length);
    expect(fs.readFileSync("/out/a.js").equals(content)).toBe(true);
    expect(body && body.buffer).toBe(content.buffer);
    expect(body && body.length).toBe(content.length);
  });

  it("keeps a slice of a larger buffer as a copy of its own size", async () => {
    const fs = createMemoryFileSystem();
    // From Node.js's pool: a few bytes of a shared, larger buffer.
    const content = Buffer.from("small");

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", content);

    const body = readMemoryFile(fs, "/out/a.js", fs.statSync("/out/a.js"));

    expect(body && body.toString()).toBe("small");
    expect(body && body.buffer.byteLength).toBe(5);
  });

  it("never changes a kept buffer when the file is written again", async () => {
    const fs = createMemoryFileSystem();
    const content = Buffer.alloc(1000, 97);

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", content);

    const fd = fs.openSync("/out/a.js", "r+");

    fs.writeSync(fd, Buffer.from("zz"), 0, 2, 10);
    fs.closeSync(fd);
    fs.appendFileSync("/out/a.js", "tail");

    const now = fs.readFileSync("/out/a.js");

    expect(content.equals(Buffer.alloc(1000, 97))).toBe(true);
    expect(now.subarray(10, 12).toString()).toBe("zz");
    expect(now.subarray(-4).toString()).toBe("tail");
    expect(
      readMemoryFile(fs, "/out/a.js", fs.statSync("/out/a.js"))?.equals(now),
    ).toBe(true);
  });

  it("writes anything but a buffer with no options as memfs does", async () => {
    const fs = createMemoryFileSystem();

    fs.mkdirSync("/out");
    await write(fs, "/out/a.txt", "text");
    await new Promise((resolve, reject) => {
      fs.writeFile("/out/b.txt", Buffer.from("buffer"), {}, (error) =>
        error ? reject(error) : resolve(undefined),
      );
    });

    expect(fs.readFileSync("/out/a.txt", "utf8")).toBe("text");
    expect(fs.readFileSync("/out/b.txt", "utf8")).toBe("buffer");
    await expect(write(fs, "/missing/a.js", Buffer.alloc(1))).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("hands nothing back for another version, a directory, a missing file or another file system", async () => {
    const fs = createMemoryFileSystem();

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", Buffer.alloc(10, 97));

    const stats = fs.statSync("/out/a.js");
    const other = createFsFromVolume(new Volume());

    other.mkdirSync("/out");
    other.writeFileSync("/out/a.js", Buffer.alloc(10, 97));

    expect(
      readMemoryFile(fs, "/out/a.js", {
        ...stats,
        size: 11,
        mtimeMs: stats.mtimeMs,
      }),
    ).toBeUndefined();
    expect(
      readMemoryFile(fs, "/out/a.js", {
        ...stats,
        size: stats.size,
        mtimeMs: stats.mtimeMs - 1000,
      }),
    ).toBeUndefined();
    expect(readMemoryFile(fs, "/out", fs.statSync("/out"))).toBeUndefined();
    expect(readMemoryFile(fs, "/out/missing.js", stats)).toBeUndefined();
    expect(
      readMemoryFile(other, "/out/a.js", other.statSync("/out/a.js")),
    ).toBeUndefined();
  });

  it("tells watchers of new content once it is all there, an empty file included", async () => {
    const fs = createMemoryFileSystem();
    const content = Buffer.alloc(1000, 97);

    fs.mkdirSync("/out");
    fs.writeFileSync("/out/a.js", "");

    /** @type {number[]} */
    const seen = [];
    const watcher = fs.watch("/out/a.js", () => {
      seen.push(fs.readFileSync("/out/a.js").length);
    });

    await write(fs, "/out/a.js", content);
    watcher.close();

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((length) => length === content.length)).toBe(true);
  });

  it("hands nothing back for a file this process may not read", async () => {
    const fs = createMemoryFileSystem();

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", Buffer.alloc(10, 97));
    fs.chmodSync("/out/a.js", 0o000);

    expect(
      readMemoryFile(fs, "/out/a.js", fs.statSync("/out/a.js")),
    ).toBeUndefined();
    expect(() => fs.readFileSync("/out/a.js")).toThrow(/EACCES/);
  });

  it("keeps a body it handed back as it was when the file is written in place", () => {
    const fs = createMemoryFileSystem();

    fs.mkdirSync("/out");
    // Written as memfs writes, with room left in its buffer.
    fs.writeFileSync("/out/a.js", Buffer.alloc(100, 97));

    const body = readMemoryFile(fs, "/out/a.js", fs.statSync("/out/a.js"));
    const fd = fs.openSync("/out/a.js", "r+");

    fs.writeSync(fd, Buffer.from("zz"), 0, 2, 0);
    fs.closeSync(fd);

    expect(body && body.equals(Buffer.alloc(100, 97))).toBe(true);
    expect(fs.readFileSync("/out/a.js").subarray(0, 2).toString()).toBe("zz");
  });

  it("hands nothing back once its reads were replaced", async () => {
    const fs = createMemoryFileSystem();

    fs.mkdirSync("/out");
    await write(fs, "/out/a.js", Buffer.alloc(10, 97));

    const stats = fs.statSync("/out/a.js");
    const { readFile, createReadStream } = fs;

    expect(readMemoryFile(fs, "/out/a.js", stats)).toBeDefined();

    fs.readFile = (...args) => readFile(...args);

    expect(readMemoryFile(fs, "/out/a.js", stats)).toBeUndefined();

    fs.readFile = readFile;
    fs.createReadStream = (...args) => createReadStream(...args);

    expect(readMemoryFile(fs, "/out/a.js", stats)).toBeUndefined();
  });
});
