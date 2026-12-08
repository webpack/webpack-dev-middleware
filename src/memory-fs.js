const memfs = require("memfs");

/** @import { Stats as FSStats } from "fs" */
/** @import { OutputFileSystem } from "./index.js" */

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

/**
 * The part of a memfs file this module touches. Not memfs's public API, so
 * every member is checked before it is used, and a memfs without them is
 * used as it is.
 * @typedef {object} MemoryFile
 * @property {Buffer} buf content, possibly with unused capacity after it
 * @property {number} capacity bytes `buf` can take before a write reallocates it
 * @property {() => number} getSize used bytes of `buf`
 * @property {() => boolean} isFile true for a file
 * @property {Date} mtime modification time
 * @property {(buf: Buffer) => void} _setBuf replaces the content, without a copy
 */

/**
 * The memfs core behind each file system the middleware made itself: only
 * those are read without a copy, since only their writes are known to replace
 * a file's buffer rather than change it in place.
 * @type {WeakMap<OutputFileSystem, { core: EXPECTED_ANY, readFile: EXPECTED_ANY, createReadStream: EXPECTED_ANY }>}
 */
const cores = new WeakMap();

const EMPTY = Buffer.alloc(0);

/**
 * @param {EXPECTED_ANY} core memfs core
 * @param {string} filename absolute path
 * @returns {MemoryFile | undefined} the file, when it is one this module can use
 */
function getFile(core, filename) {
  let node;

  try {
    const link = core.getResolvedLink(filename);

    node = link && link.getNode();
  } catch {
    return undefined;
  }

  if (
    !node ||
    !Buffer.isBuffer(node.buf) ||
    typeof node.getSize !== "function" ||
    typeof node.isFile !== "function" ||
    typeof node._setBuf !== "function" ||
    typeof node.capacity !== "number" ||
    !node.isFile()
  ) {
    return undefined;
  }

  return node;
}

/**
 * A memfs file system that keeps the `Buffer` webpack writes as the file's
 * content, rather than a copy of it in a buffer twice its size: memfs's
 * `writeFile` truncates the file and appends to it, growing its buffer in
 * doublings. The buffer is webpack's own, which webpack's cache may also hold,
 * so the file is marked full: any later write to it goes to a new buffer, and
 * never changes webpack's.
 * @returns {OutputFileSystem} the file system
 */
function createMemoryFileSystem() {
  const volume = new memfs.Volume();
  /** @type {EXPECTED_ANY} */
  const fs = memfs.createFsFromVolume(volume);
  /** @type {EXPECTED_ANY} */
  const core = /** @type {EXPECTED_ANY} */ (volume)._core;

  if (!core || typeof core.getResolvedLink !== "function") {
    return fs;
  }

  const { writeFile } = fs;

  /**
   * @param {EXPECTED_ANY} file file
   * @param {EXPECTED_ANY} data data
   * @param {EXPECTED_ANY} options options, or the callback
   * @param {EXPECTED_ANY=} callback callback
   */
  fs.writeFile = (file, data, options, callback) => {
    if (typeof options === "function" && callback === undefined) {
      callback = options;
      options = undefined;
    }

    // Only the call webpack makes: a path, a buffer and no options.
    if (
      typeof file !== "string" ||
      !Buffer.isBuffer(data) ||
      options !== undefined ||
      typeof callback !== "function"
    ) {
      writeFile(file, data, options, callback);
      return;
    }

    // Created, or truncated, through memfs, so it is a file as any other:
    // its mode, times and watchers. Only its content is set directly.
    writeFile(file, EMPTY, (/** @type {Error | null} */ error) => {
      if (error) {
        callback(error);
        return;
      }

      const node = getFile(core, file);

      if (!node) {
        writeFile(file, data, callback);
        return;
      }

      // A slice of a larger buffer, such as one from Node.js's pool for a
      // small file, would keep all of it alive: kept as a copy of its own.
      const content =
        data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
          ? data
          : Buffer.from(
              data.buffer.slice(
                data.byteOffset,
                data.byteOffset + data.byteLength,
              ),
            );

      node._setBuf(content);
      // Full: a write at any position reallocates first.
      node.capacity = 0;
      callback(null);
    });
  };

  cores.set(fs, {
    core,
    readFile: fs.readFile,
    createReadStream: fs.createReadStream,
  });

  return fs;
}

/**
 * The content of a file in a file system from `createMemoryFileSystem`,
 * without a copy, if it is still the version `stats` describes.
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {string} filename absolute path
 * @param {FSStats} stats the version wanted
 * @returns {Buffer | undefined} the content, or `undefined` to read it as from any file system
 */
function readMemoryFile(outputFileSystem, filename, stats) {
  const own = cores.get(outputFileSystem);

  // Read as from any file system once its reads were replaced, by a tool
  // that watches them or a test that makes them fail: they are what decides.
  if (
    !own ||
    outputFileSystem.readFile !== own.readFile ||
    outputFileSystem.createReadStream !== own.createReadStream
  ) {
    return undefined;
  }

  const node = getFile(own.core, filename);

  if (!node) {
    return undefined;
  }

  const size = node.getSize();
  const modified =
    typeof stats.mtimeMs === "undefined"
      ? stats.mtime.getTime()
      : stats.mtimeMs;

  if (size !== stats.size || node.mtime.getTime() !== modified) {
    return undefined;
  }

  return node.buf.subarray(0, size);
}

module.exports = { createMemoryFileSystem, readMemoryFile };
