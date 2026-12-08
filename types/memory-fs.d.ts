export type EXPECTED_ANY = any;
/**
 * The part of a memfs file this module touches. Not memfs's public API, so
 * every member is checked before it is used, and a memfs without them is
 * used as it is.
 */
export type MemoryFile = {
  /**
   * content, possibly with unused capacity after it
   */
  buf: Buffer;
  /**
   * bytes `buf` can take before a write reallocates it
   */
  capacity: number;
  /**
   * used bytes of `buf`
   */
  getSize: () => number;
  /**
   * true for a file
   */
  isFile: () => boolean;
  /**
   * access time
   */
  atime: Date;
  /**
   * modification time
   */
  mtime: Date;
  /**
   * whether this process may read it
   */
  canRead?: (() => boolean) | undefined;
  /**
   * replaces the content, without a copy
   */
  _setBuf: (buf: Buffer) => void;
};
/**
 * A memfs file system that keeps the `Buffer` webpack writes as the file's
 * content, rather than a copy of it in a buffer twice its size: memfs's
 * `writeFile` truncates the file and appends to it, growing its buffer in
 * doublings. The buffer is webpack's own, which webpack's cache may also hold,
 * so the file is marked full: any later write to it goes to a new buffer, and
 * never changes webpack's.
 * @returns {OutputFileSystem} the file system
 */
export function createMemoryFileSystem(): OutputFileSystem;
/**
 * The content of a file in a file system from `createMemoryFileSystem`,
 * without a copy, if it is still the version `stats` describes.
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {string} filename absolute path
 * @param {FSStats} stats the version wanted
 * @returns {Buffer | undefined} the content, or `undefined` to read it as from any file system
 */
export function readMemoryFile(
  outputFileSystem: OutputFileSystem,
  filename: string,
  stats: FSStats,
): Buffer | undefined;
import type { OutputFileSystem } from "./index.js";
import type { Stats as FSStats } from "fs";
