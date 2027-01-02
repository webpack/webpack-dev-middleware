// Everything the middleware needs that is not the middleware itself: the
// framework shims, the response helpers, the CORS rules for the hot endpoint,
// the media-type table and the client injection.
//
// One module rather than five. These were all loaded on every require of this
// package anyway — `index.js` and `hot.js` pulled each of them in at the top —
// so folding them together drops four module resolutions without changing what
// gets parsed. The parts that are genuinely conditional are not here: the
// WebSocket server is required when a `ws` transport is built, and `mime-db`
// when the first type is looked up.

const crypto = require("node:crypto");
const path = require("node:path");

/** @import { IncomingMessage, ServerResponse, OutputFileSystem, Logger } from "./middleware.js" */

const matchHtmlRegExp = /["'&<>]/;

/**
 * @param {string} string raw HTML
 * @returns {string} escaped HTML
 */
function escapeHtml(string) {
  const str = `${string}`;
  const match = matchHtmlRegExp.exec(str);

  if (!match) {
    return str;
  }

  let escape;
  let html = "";
  let index = 0;
  let lastIndex = 0;

  for ({ index } = match; index < str.length; index++) {
    switch (str.charCodeAt(index)) {
      // "
      case 34:
        escape = "&quot;";
        break;
      // &
      case 38:
        escape = "&amp;";
        break;
      // '
      case 39:
        escape = "&#39;";
        break;
      // <
      case 60:
        escape = "&lt;";
        break;
      // >
      case 62:
        escape = "&gt;";
        break;
      default:
        continue;
    }

    if (lastIndex !== index) {
      // eslint-disable-next-line unicorn/prefer-string-slice
      html += str.substring(lastIndex, index);
    }

    lastIndex = index + 1;
    html += escape;
  }

  // eslint-disable-next-line unicorn/prefer-string-slice
  return lastIndex !== index ? html + str.substring(lastIndex, index) : html;
}

/** @import { Stats, ReadStream } from "fs" */

/**
 * Parse an HTTP Date into a number.
 * @param {string} date date
 * @returns {number} timestamp
 */
function parseHttpDate(date) {
  const timestamp = date && Date.parse(date);

  // istanbul ignore next: guard against date.js Date.parse patching
  return typeof timestamp === "number" ? timestamp : Number.NaN;
}

/** @typedef {{ start: number, end: number }} Range */

/**
 * A byte position in a `Range` header: digits only.
 * @param {string} str str
 * @returns {number} position, or `NaN` when it is not one
 */
function parseRangePosition(str) {
  return /^\d+$/.test(str) ? Number(str) : Number.NaN;
}

/**
 * Parse a `Range` header against a representation of `size` bytes.
 *
 * Follows `range-parser` v1: `-2` when the header is malformed, `-1` when no
 * range in it can be satisfied, otherwise the satisfiable ranges, with
 * last-byte positions past the end clamped to it.
 *
 * With `combine`, overlapping and adjacent ranges are merged and the merged
 * ranges kept in the order they were asked for: each takes the place of the
 * first requested range it holds.
 * @param {number} size size of the representation
 * @param {string} str value of the `Range` header
 * @param {{ combine?: boolean }=} options options
 * @returns {-1 | -2 | Range[]} ranges, or an error code
 */
function parseRange(size, str, options) {
  const index = str.indexOf("=");

  if (index === -1) {
    return -2;
  }

  /** @type {(Range & { index: number })[]} */
  const ranges = [];

  for (const item of str.slice(index + 1).split(",")) {
    const dash = item.indexOf("-");

    if (dash === -1) {
      return -2;
    }

    const startStr = item.slice(0, dash).trim();
    const endStr = item.slice(dash + 1).trim();

    let start = parseRangePosition(startStr);
    let end = parseRangePosition(endStr);

    if (startStr.length === 0) {
      // Suffix range: the last `end` bytes.
      start = size - end;
      end = size - 1;
    } else if (endStr.length === 0) {
      end = size - 1;
    }

    if (end > size - 1) {
      end = size - 1;
    }

    if (Number.isNaN(start) || Number.isNaN(end)) {
      return -2;
    }

    // Unsatisfiable: skipped.
    if (start > end || start < 0) {
      continue;
    }

    ranges.push({ start, end, index: ranges.length });
  }

  if (ranges.length === 0) {
    return -1;
  }

  if (!options || !options.combine) {
    return ranges.map(({ start, end }) => ({ start, end }));
  }

  const ordered = ranges.toSorted((a, b) => a.start - b.start);

  let last = 0;

  for (let i = 1; i < ordered.length; i++) {
    const range = ordered[i];
    const current = ordered[last];

    if (range.start > current.end + 1) {
      ordered[++last] = range;
    } else {
      // Overlapping or adjacent: merged, in the place of the first asked for.
      current.end = Math.max(current.end, range.end);
      current.index = Math.min(current.index, range.index);
    }
  }

  ordered.length = last + 1;

  return ordered
    .toSorted((a, b) => a.index - b.index)
    .map(({ start, end }) => ({ start, end }));
}

/**
 * @param {"bytes"} type type
 * @param {number} size size
 * @param {Range=} range range
 * @returns {string} value of content range header
 */
function getValueContentRangeHeader(type, size, range) {
  return `${type} ${range ? `${range.start}-${range.end}` : "*"}/${size}`;
}

/**
 * Generate a tag for a stat.
 * @param {Stats} stats stats
 * @returns {{ hash: string }} etag
 */
function statTag(stats) {
  const mtime = stats.mtime.getTime().toString(16);
  const size = stats.size.toString(16);

  return { hash: `W/"${size}-${mtime}"` };
}

/**
 * Generate an entity tag.
 * @param {Buffer | ReadStream} entity entity
 * @returns {Promise<{ hash: string }>} etag
 */
async function entityTag(entity) {
  const sha1 = crypto.createHash("sha1");

  if (!Buffer.isBuffer(entity)) {
    let byteLength = 0;

    // Hashed as it is read, and not kept: holding every chunk would hold the
    // whole file in memory for each request that asks for it.
    await new Promise((resolve, reject) => {
      entity
        .on("data", (chunk) => {
          sha1.update(chunk);
          byteLength += /** @type {Buffer} */ (chunk).byteLength;
        })
        .on("end", () => {
          resolve(sha1);
        })
        .on("error", reject);
    });

    return {
      hash: `"${byteLength.toString(16)}-${sha1.digest("base64").slice(0, 27)}"`,
    };
  }

  if (entity.byteLength === 0) {
    // Fast-path empty
    return { hash: '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"' };
  }

  // Compute hash of entity
  const hash = sha1.update(entity).digest("base64").slice(0, 27);

  // Compute length of entity
  const { byteLength } = entity;

  return { hash: `"${byteLength.toString(16)}-${hash}"` };
}

/**
 * Create a simple ETag.
 * @param {Buffer | ReadStream | Stats} entity entity
 * @returns {Promise<{ hash: string }>} etag
 */
async function etag(entity) {
  const isStrong =
    Buffer.isBuffer(entity) ||
    typeof (/** @type {ReadStream} */ (entity).pipe) === "function";

  return isStrong
    ? entityTag(/** @type {Buffer | ReadStream} */ (entity))
    : statTag(/** @type {import("fs").Stats} */ (entity));
}

const cacheStore = new WeakMap();

// These caches are keyed by request data — a url, or a `Range` header — so
// the key space is only as bounded as what clients send. Without a limit a
// long-running server keeps every key it has ever seen, so the cache is an
// LRU: enough to serve a project's assets, capped for everything else.
const DEFAULT_MAX_CACHE_SIZE = 1000;

/**
 * @template {[string, ...unknown[]]} Args
 * @template T
 * @param {(...args: Args) => T} fn memorized function
 * @param {({ cache?: Map<string, { data: T }>, maxSize?: number } | undefined)=} cache cache
 * @param {((value: T) => T)=} callback callback
 * @returns {(...args: Args) => T} new function
 * @throws {TypeError} when `maxSize` is not a positive integer
 */
function memorize(
  fn,
  { cache = new Map(), maxSize = DEFAULT_MAX_CACHE_SIZE } = {},
  callback = undefined,
) {
  // A non-positive or fractional limit would never evict, or never terminate below.
  if (!Number.isInteger(maxSize) || maxSize < 1) {
    throw new TypeError("The 'maxSize' option must be a positive integer.");
  }

  /**
   * @param {Args} arguments_ args
   * @returns {T} result
   */
  const memoized = (...arguments_) => {
    const [key] = arguments_;
    const cacheItem = cache.get(key);

    if (cacheItem) {
      // Re-inserting moves the key to the end of the map's insertion order,
      // which is what makes the first key the least recently used one.
      cache.delete(key);
      cache.set(key, cacheItem);

      return cacheItem.data;
    }

    // @ts-expect-error -- `this` is whatever the memoized function is called with
    let result = fn.apply(this, arguments_);

    if (callback) {
      result = callback(result);
    }

    // A loop, because a caller-supplied cache can start out over the limit.
    while (cache.size >= maxSize) {
      cache.delete(/** @type {string} */ (cache.keys().next().value));
    }

    cache.set(key, {
      data: result,
    });

    return result;
  };

  cacheStore.set(memoized, cache);

  return memoized;
}

/**
 * Parse a HTTP token list.
 * @param {string} str str
 * @returns {string[]} tokens
 */
function parseTokenList(str) {
  let end = 0;
  let start = 0;

  const list = [];

  // gather tokens
  for (let i = 0, len = str.length; i < len; i++) {
    switch (str.charCodeAt(i)) {
      case 0x20 /*   */:
        if (start === end) {
          end = i + 1;
          start = end;
        }
        break;
      case 0x2c /* , */:
        if (start !== end) {
          list.push(str.slice(start, end));
        }
        end = i + 1;
        start = end;
        break;
      default:
        end = i + 1;
        break;
    }
  }

  // final token
  if (start !== end) {
    list.push(str.slice(start, end));
  }

  return list;
}

/**
 * @typedef {object} ExpectedIncomingMessage
 * @property {((name: string) => string | string[] | undefined)=} getHeader get header extra method
 * @property {(() => string | undefined)=} getMethod get method extra method
 * @property {(() => string | undefined)=} getURL get URL extra method
 * @property {string=} originalUrl an extra option for `fastify` (and `@fastify/express`) to get original URL
 * @property {string=} id an extra option for `fastify` (and `@fastify/express`) to get ID of request
 */

/**
 * @typedef {object} ExpectedServerResponse
 * @property {((status: number) => void)=} setStatusCode set status code
 * @property {(() => number)=} getStatusCode get status code
 * @property {((name: string) => string | string[] | undefined | number)} getHeader get header
 * @property {((name: string, value: number | string | Readonly<string[]>) => ExpectedServerResponse)=} setHeader set header
 * @property {((name: string) => void)=} removeHeader remove header
 * @property {((data: string | Buffer) => void)=} send send
 * @property {((data?: string | Buffer) => void)=} finish finish
 * @property {(() => string[])=} getResponseHeaders get response header
 * @property {(() => boolean)=} getHeadersSent get headers sent
 * @property {((data: ReadStream) => void)=} stream stream
 * @property {(() => ServerResponse | undefined)=} getOutgoing get outgoing
 * @property {((name: string, value: unknown) => void)=} setState set state
 */

/**
 * @template {IncomingMessage & ExpectedIncomingMessage} Request
 * @param {Request} req req
 * @param {string} name name
 * @returns {string | string[] | undefined} request header
 */
function getRequestHeader(req, name) {
  // Pseudo API
  if (typeof req.getHeader === "function") {
    return req.getHeader(name);
  }

  return req.headers[name];
}

/**
 * @template {IncomingMessage & ExpectedIncomingMessage} Request
 * @param {Request} req req
 * @returns {string | undefined} request method
 */
function getRequestMethod(req) {
  // Pseudo API
  if (typeof req.getMethod === "function") {
    return req.getMethod();
  }

  return req.method;
}

/**
 * @template {IncomingMessage & ExpectedIncomingMessage} Request
 * @param {Request} req req
 * @returns {string | undefined} request URL
 */
function getRequestURL(req) {
  // Pseudo API
  if (typeof req.getURL === "function") {
    return req.getURL();
  }
  // Fastify decodes URI by default, our logic is based on encoded URI.
  // `req.url` may be modified by middleware (e.g. connect-history-api-fallback), in which case we use req.url instead.
  // `req.id` is a special property of `fastify`
  else if (req.id && req.originalUrl) {
    try {
      if (req.url === decodeURI(req.originalUrl)) {
        return req.originalUrl;
      }
    } catch {
      // decodeURI can throw on malformed sequences, fall through
    }
  }

  return req.url;
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {number} code code
 * @returns {void}
 */
function setStatusCode(res, code) {
  // Pseudo API
  if (typeof res.setStatusCode === "function") {
    res.setStatusCode(code);

    return;
  }

  // Node.js API

  res.statusCode = code;
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {number} status code
 */
function getStatusCode(res) {
  // Pseudo API
  if (typeof res.getStatusCode === "function") {
    return res.getStatusCode();
  }

  return res.statusCode;
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @returns {string | string[] | undefined | number} header
 */
function getResponseHeader(res, name) {
  // Real and Pseudo API
  return res.getHeader(name);
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @param {number | string | Readonly<string[]>} value value
 * @returns {Response} response
 */
function setResponseHeader(res, name, value) {
  // Real and Pseudo API
  return res.setHeader(name, value);
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @returns {void}
 */
function removeResponseHeader(res, name) {
  // Real and Pseudo API
  res.removeHeader(name);
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {string[]} header names
 */
function getResponseHeaders(res) {
  // Pseudo API
  if (typeof res.getResponseHeaders === "function") {
    return res.getResponseHeaders();
  }

  return res.getHeaderNames();
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {boolean} true when headers were sent, otherwise false
 */
function getHeadersSent(res) {
  // Pseudo API
  if (typeof res.getHeadersSent === "function") {
    return res.getHeadersSent();
  }

  return res.headersSent;
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {import("fs").ReadStream} bufferOrStream buffer or stream
 */
function pipe(res, bufferOrStream) {
  // Pseudo API and Koa API
  if (typeof res.stream === "function") {
    // Writable stream into Readable stream
    res.stream(bufferOrStream);
    return;
  }

  // Node.js API and Express API and Hapi API
  bufferOrStream.pipe(res);
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string | Buffer} bufferOrString buffer or string
 * @returns {void}
 */
function send(res, bufferOrString) {
  // The `send` a framework wrapper puts next to its `finish`, for Koa, Hapi,
  // Hono and the like. Not Express's own: it would add an `ETag` of its own,
  // even with `etag` off, and answer `304`s by it, which a body sent as a
  // stream never gets.
  if (typeof res.send === "function" && typeof res.finish === "function") {
    res.send(bufferOrString);
    return;
  }

  res.end(bufferOrString);
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {(string | Buffer)=} data data
 */
function finish(res, data) {
  // Pseudo API and Express API and Koa API
  if (typeof res.finish === "function") {
    res.finish(data);
    return;
  }

  // Pseudo API and Express API and Koa API
  res.end(data);
}

/**
 * @param {string} filename filename
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {number} start start
 * @param {number} end end, inclusive
 * @param {number=} length how many bytes that is, which `start` and `end` cannot say for an empty file: both are `0` for it, as for a one-byte file or the range `0-0`
 * @returns {{ bufferOrStream: (Buffer | import("fs").ReadStream), byteLength: number }} result with buffer or stream and byte length
 */
function createReadStreamOrReadFile(
  filename,
  outputFileSystem,
  start,
  end,
  length = end - start + 1,
) {
  // Stream logic
  const isFsSupportsStream =
    typeof outputFileSystem.createReadStream === "function";

  if (isFsSupportsStream) {
    return {
      bufferOrStream:
        /** @type {typeof import("fs").createReadStream} */
        (outputFileSystem.createReadStream)(filename, { start, end }),
      byteLength: length,
    };
  }

  // Cut to the range, as the stream is: the whole file under the length and
  // `Content-Range` of a part of it would be a malformed response.
  const buffer = outputFileSystem
    .readFileSync(filename)
    .subarray(start, start + length);

  return { bufferOrStream: buffer, byteLength: buffer.byteLength };
}

/**
 * The body of a `206` answer to a request for more than one range: a
 * `multipart/byteranges` message, each part the bytes of one range under its
 * own `Content-Type` and `Content-Range` (RFC 9110, section 14.6).
 *
 * Streamed one range after another when the file system can stream, so a
 * request for a few slices of a large asset reads only those; a buffer when it
 * cannot.
 * @param {string} filename filename
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {Range[]} ranges the ranges, in the order asked for
 * @param {number} size the size of the whole file
 * @param {string | undefined} contentType the file's own `Content-Type`
 * @returns {{ bufferOrStream: (Buffer | import("stream").Readable), byteLength: number, boundary: string }} the body, its length and the boundary between its parts
 */
function createMultipartByteranges(
  filename,
  outputFileSystem,
  ranges,
  size,
  contentType,
) {
  const boundary = crypto.randomBytes(12).toString("hex");
  const heads = ranges.map((range, index) =>
    Buffer.from(
      `${index === 0 ? "" : "\r\n"}--${boundary}\r\n${
        contentType ? `Content-Type: ${contentType}\r\n` : ""
      }Content-Range: ${getValueContentRangeHeader("bytes", size, range)}\r\n\r\n`,
    ),
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  let { byteLength } = tail;

  for (const [index, range] of ranges.entries()) {
    byteLength += heads[index].byteLength + (range.end - range.start + 1);
  }

  if (typeof outputFileSystem.createReadStream !== "function") {
    const whole = outputFileSystem.readFileSync(filename);
    /** @type {Buffer[]} */
    const chunks = [];

    for (const [index, range] of ranges.entries()) {
      chunks.push(heads[index], whole.subarray(range.start, range.end + 1));
    }

    chunks.push(tail);

    return { bufferOrStream: Buffer.concat(chunks), byteLength, boundary };
  }

  const { Readable } = require("node:stream");

  /**
   * @returns {AsyncGenerator<Buffer>} the parts, one range at a time
   */
  async function* parts() {
    for (const [index, range] of ranges.entries()) {
      yield heads[index];

      // Opened as it is reached, so only one is open at a time.
      yield* /** @type {typeof import("fs").createReadStream} */ (
        outputFileSystem.createReadStream
      )(filename, { start: range.start, end: range.end });
    }

    yield tail;
  }

  return { bufferOrStream: Readable.from(parts()), byteLength, boundary };
}

/**
 * @param {import("fs").ReadStream} stream stream
 * @param {boolean} suppress do need suppress?
 * @returns {void}
 */
function destroyStream(stream, suppress) {
  if (stream.destroyed) {
    return;
  }

  stream.destroy();

  if (typeof stream.addListener === "function" && suppress) {
    stream.removeAllListeners("error");
    stream.addListener("error", () => {});
  }
}

/**
 * Has this request's or response's connection closed, so nothing written to
 * it can arrive? Under HTTP/2 that is said only by the stream the two share.
 * @param {{ destroyed?: boolean, stream?: unknown }} message the request or the response
 * @returns {boolean} true when it has closed
 */
function isConnectionClosed(message) {
  const { stream } =
    /** @type {{ stream?: { destroyed?: boolean, closed?: boolean } }} */ (
      message
    );

  return (
    message.destroyed === true ||
    (typeof stream === "object" &&
      stream !== null &&
      (stream.destroyed === true || stream.closed === true))
  );
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {Response} res res
 */
function getOutgoing(res) {
  // Pseudo API and Express API and Koa API
  if (typeof res.getOutgoing === "function") {
    return /** @type {Response} */ (res.getOutgoing());
  }

  return res;
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 */
function initState(res) {
  if (typeof res.setState === "function") {
    return;
  }

  // fixes #282. credit @cexoso. in certain edge situations res.locals is undefined.
  res.locals ||= {};
}

/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @param {unknown} value state
 * @returns {void}
 */
function setState(res, name, value) {
  if (typeof res.setState === "function") {
    res.setState(name, value);

    return;
  }

  /** @type {Record<string, unknown>} */
  (res.locals)[name] = value;
}

// Convert a Node.js `Readable` into a Web `ReadableStream` ourselves so we can
// hand it to Hono in a form `@hono/node-server` fast-paths through
// `responseViaCache` -> `writeFromReadableStream`. Avoids Node's internal
// `Readable.toWeb` adapter, which races on late `error`/`close` events from
// `fs.ReadStream` and throws "Invalid state: ReadableStream already closed"
// (notably on Windows + Node 20). All controller transitions are guarded.
// TODO remove this helper (and its use in honoWrapper) when the upstream race
// is fixed and the minimum supported Node version no longer reproduces it:
//   - https://github.com/honojs/node-server/issues/233
//   - https://github.com/honojs/node-server/pull/299
/**
 * @param {import("fs").ReadStream} stream node readable stream
 * @returns {ReadableStream<Uint8Array>} web readable stream
 */
function nodeReadableToWebStream(stream) {
  // ReadableStream has been a global since Node 16.5 and is stable in practice
  // since Node 18; eslint-plugin-n flags it as experimental.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  return new ReadableStream({
    start(controller) {
      let closed = false;
      /** @type {() => void} */
      let cleanup;

      /**
       * @param {Buffer | string} chunk chunk
       */
      const onData = (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(
            chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
          );
        } catch {
          // Controller already closed/errored; nothing to do.
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          stream.pause();
        }
      };
      const onEnd = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };
      /**
       * @param {Error} err err
       */
      const onError = (err) => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.error(err);
        } catch {
          // Already closed/errored.
        }
      };
      cleanup = () => {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onError);
      };

      // Stream may have already finished by the time we wrap it (empty file
      // path resolved on the `end` event in `res.stream`).
      if (stream.readableEnded || stream.destroyed) {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
        return;
      }

      stream.on("data", onData);
      stream.once("end", onEnd);
      stream.once("error", onError);
    },
    pull() {
      if (typeof stream.resume === "function") {
        stream.resume();
      }
    },
    cancel(reason) {
      if (typeof stream.destroy === "function") {
        stream.destroy(reason instanceof Error ? reason : undefined);
      }
    },
  });
}

// --------------------------------------------------------------------------
// CORS, for the hot endpoint
//
// Who may reach the event stream or open a WebSocket to it. The middleware
// decides the default here because it writes the header itself; the policy is
// the server's, through `hot.cors`.
// --------------------------------------------------------------------------

/** @import { CorsOption, CorsOrigin, HotOptions, HotClientOptions } from "./hot.js" */

// Only the machine the build is running on: `localhost` and anything under it,
// `127.0.0.1` and `[::1]`, on any port and either scheme. A page on another
// port of the same machine is the one cross-origin case that is normal in
// development, and nothing a remote site can be served from matches this. The
// same set, and the same reasoning, as Vite's `server.cors` default.
//
// Anchored at both ends on purpose: `http://localhost.evil.example` must not
// read as a local origin.
const CORS_LOCAL_ORIGINS =
  /^https?:\/\/(?:(?:[^:]+\.)?localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

// A secret the injected client carries and the endpoint requires, so reaching
// the stream takes something a page has to have been given rather than a
// header a browser may or may not send.
//
// Why a secret and not a better header check: `cors` is answered by `Origin`,
// and the `Origin`/`Sec-Fetch-*` family is absent entirely when the
// destination is not potentially trustworthy — plain `http` to anything but
// `localhost`. webpack-dev-server shipped two fixes built on those headers and
// both were bypassed that way (CVE-2026-6402, then CVE-2026-14620). A token
// does not ask the browser to volunteer anything.
//
// What it does not do: the client reads it from its entry query, so it is a
// string in the bundle. An attacker who can already read the bundle
// cross-origin — the same plain-`http`-to-a-LAN-address case, where nothing
// sets `Cross-Origin-Resource-Policy` — reads the token with it. Closing that
// needs the response header and a host allowlist, which belong to whoever owns
// the server. This hardens every case where the bundle is not readable, and is
// defence in depth in the case where it is.
//
// Off by default on BOTH transports, because requiring one by default breaks
// a client the middleware did not inject — and `inject` being on does not mean
// a client was injected. An entry is skipped when every entry point already
// pulls the client in (the developer wired it themselves, which the README
// documents), when `hot.transport` is a function, and for a non-web target.
// In each of those the endpoint would demand a token nothing had been given,
// and every client would be refused with a `403`.
//
// TODO in the next major release default both to `true`, alongside the `cors`
// default above, and hand the token to a client the middleware did not inject
// some way that does not depend on the entry query.
const HOT_DEFAULT_TOKEN = false;

/**
 * The resolved answer to "may this origin read the stream": no origin may, any
 * origin may, or ask this.
 * @typedef {false | "*" | ((origin: string) => boolean)} CorsGrant
 */

/**
 * Does one origin match what the `cors` option allows?
 * @param {string} origin the origin the request carried
 * @param {CorsOrigin} allowed what the option allows
 * @returns {boolean} true when the origin is allowed
 */
function matchOrigin(origin, allowed) {
  if (typeof allowed === "function") {
    return Boolean(allowed(origin));
  }

  if (typeof allowed === "string") {
    return allowed === "*" || allowed === origin;
  }

  if (Array.isArray(allowed)) {
    for (const each of allowed) {
      if (matchOrigin(origin, each)) {
        return true;
      }
    }

    return false;
  }

  // `test()` on a `g` or `y` pattern leaves `lastIndex` at the end of the
  // match, and the option is resolved once and reused for every request — so
  // the next request from the same origin would start matching mid-string and
  // be refused, alternating allowed and not. Only those two flags read
  // `lastIndex`, so only they need it reset.
  if (allowed.global || allowed.sticky) {
    allowed.lastIndex = 0;
  }

  return allowed.test(origin);
}

/**
 * Read the `cors` option once, so each request costs a call rather than a walk
 * back through every form the option can take.
 * @param {CorsOption} cors the option, as it was given, or the transport's default when it was not
 * @returns {CorsGrant} the resolved answer
 */
function resolveCors(cors) {
  if (cors === false || cors === true) {
    return cors && "*";
  }

  // `{ origin }`, as Vite and `expressjs/cors` are configured, so a
  // configuration written for one of those reads the same here.
  const allowed =
    typeof cors === "object" &&
    !Array.isArray(cors) &&
    !(cors instanceof RegExp)
      ? cors.origin
      : cors;

  if (allowed === false || typeof allowed === "undefined") {
    return false;
  }

  if (allowed === "*") {
    return "*";
  }

  // `origin: true` reflects whatever asked, which is how `expressjs/cors`
  // reads it — every origin, but named rather than wildcarded.
  if (allowed === true) {
    return () => true;
  }

  return (origin) => matchOrigin(origin, allowed);
}

// The schemes an `Origin` may have to be this server's own: over TLS, only
// `https:`; otherwise either, for a proxy that terminates TLS in front of it.
const SECURE_SCHEMES = ["https:"];
const ANY_SCHEMES = ["http:", "https:"];

/**
 * Is this request's origin the one it was sent to?
 *
 * The middleware never knows the url it is mounted under, so its own origin is
 * only ever readable from the request: whatever answered is whatever the client
 * addressed. Both sides carry the port when it is not the scheme's default, so
 * they are compared as they arrived.
 * @param {IncomingMessage} req the request
 * @param {string} origin the `Origin` it carried
 * @returns {boolean} true when the two are the same origin
 */
function isSameOrigin(req, origin) {
  try {
    // `"null"` — what a sandboxed frame or a `file:` page sends — does not
    // parse, and so is never the same origin as anything.
    const url = new URL(origin);

    // `host` drops the scheme, and the port when it is the scheme's default,
    // so `http://host` and `https://host` read the same: the scheme is
    // compared on its own.
    const isSecure = Boolean(
      /** @type {import("tls").TLSSocket | undefined} */ (req.socket)
        ?.encrypted,
    );

    return (
      (isSecure ? SECURE_SCHEMES : ANY_SCHEMES).includes(url.protocol) &&
      url.host === getRequestHeader(req, "host")
    );
  } catch {
    return false;
  }
}

/**
 * Add the cross-origin grant the `cors` option asks for, if any.
 *
 * Without a grant the browser will not hand a cross-origin `EventSource`
 * response to the page, which is what keeps a build's errors — module paths and
 * the source frames webpack puts in a parse error — from being readable by any
 * site the developer happens to have open. Nothing is rejected: the request is
 * answered either way, and the browser decides what to do with it.
 *
 * No same-origin case to handle here, unlike an upgrade: a browser sends no
 * `Origin` at all for a same-origin `EventSource`, and would not consult these
 * headers if it did.
 * @param {CorsGrant} grant the resolved grant
 * @param {IncomingMessage} req the request joining the stream
 * @param {Record<string, string>} headers the response headers, added to in place
 */
function applyCors(grant, req, headers) {
  if (grant === false) {
    return;
  }

  if (grant === "*") {
    headers["Access-Control-Allow-Origin"] = "*";
    return;
  }

  // The header names a single origin, so the request's own is echoed back when
  // it is an allowed one. `Vary` goes out either way: without it a cache that
  // kept this response could hand it to a page on another origin, grant and
  // all.
  headers.Vary = "Origin";

  // Through the framework abstraction: a request does not always carry
  // `headers` of its own — under Hono it answers `getHeader` instead, and
  // reading the property straight off it grants nothing to anyone.
  const origin = getRequestHeader(req, "origin");

  if (typeof origin === "string" && grant(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
}

/**
 * May this WebSocket handshake go ahead?
 *
 * A handshake is not subject to CORS — a browser sends `Origin` and pays no
 * attention to what comes back — so the same option can only be honoured here
 * by refusing the upgrade. Two cases are allowed whatever the option says,
 * because neither is a page on another origin reading the stream.
 *
 * A request with no `Origin` at all is not a browser: browsers always send one
 * on a handshake, while a Node client, a proxy's health check or a test
 * harness does not, and refusing those would break them for nothing.
 *
 * A request whose `Origin` is the one it was addressed to is the page the
 * middleware is serving. `EventSource` gets this for free, since the browser
 * knows a same-origin read needs no grant; an upgrade has to work it out.
 * @param {CorsGrant} grant the resolved grant
 * @param {IncomingMessage} req the request being upgraded
 * @returns {boolean} true when the upgrade may proceed
 */
function isUpgradeAllowed(grant, req) {
  const origin = getRequestHeader(req, "origin");

  if (typeof origin !== "string") {
    return true;
  }

  if (isSameOrigin(req, origin)) {
    return true;
  }

  if (grant === false) {
    return false;
  }

  return grant === "*" || grant(origin);
}

/**
 * The token the endpoint will require, if any.
 * @param {boolean | string | undefined} option the `hot.token` option
 * @returns {string | false} the token, or false when the endpoint requires none
 */
function resolveToken(option) {
  // A token of your own, for a consumer that has to be able to construct the
  // url without being handed one — a script, or a client you wrote.
  if (typeof option === "string") {
    return option.length > 0 ? option : false;
  }

  const wanted = option ?? HOT_DEFAULT_TOKEN;

  if (!wanted) {
    return false;
  }

  // 9 bytes rather than a round 8 or 16: `base64url` encodes it without
  // padding, so the query carries 12 characters and no `=`. The same size Vite
  // and Rsbuild use for theirs.
  return crypto.randomBytes(9).toString("base64url");
}

/**
 * Does a url's pathname match an expected path exactly?
 *
 * Pathname only: the hot endpoint is reached with a query on it — the client's
 * options, and the token — and with a fragment from a page that has one.
 * @param {string | undefined} url url
 * @param {string} expected expected pathname
 * @returns {boolean} true when the url pathname matches the expected path
 */
function pathMatch(url, expected) {
  if (!url) return false;

  if (url === expected) return true;

  // Every request is asked this while `hot` is on, nearly all of them for
  // something else. One whose url does not hold the path's last segment
  // cannot be the endpoint: parsing only drops a host, dot segments, a query
  // or a fragment, which adds no characters — save for percent-encoding and
  // the tabs and newlines a url parser strips, which go the long way, on
  // either side: a path written with `%22` is matched by a `"` that parsing
  // encodes.
  const tail = expected.slice(expected.lastIndexOf("/") + 1);

  if (
    tail &&
    !tail.includes("%") &&
    !url.includes(tail) &&
    !/[\t\n\r%]/.test(url)
  ) {
    return false;
  }

  try {
    return new URL(url, "http://localhost").pathname === expected;
  } catch {
    return false;
  }
}

/**
 * Does the request carry the token the endpoint requires?
 *
 * Compared in constant time. The comparison is not a plausible oracle — a
 * token lives for one run of one dev server — but a length-dependent early
 * return would be the kind of thing a reader has to reason about, and
 * `timingSafeEqual` costs nothing here.
 * @param {string | false} expected the resolved token, or false when none is required
 * @param {IncomingMessage} req the request
 * @returns {boolean} true when the request may proceed
 */
function isTokenValid(expected, req) {
  if (expected === false) {
    return true;
  }

  let given;

  try {
    given = new URL(
      /** @type {string} */ (req.url),
      "http://localhost",
    ).searchParams.get("token");
  } catch {
    return false;
  }

  if (typeof given !== "string") {
    return false;
  }

  const a = Buffer.from(given);
  const b = Buffer.from(expected);

  // `timingSafeEqual` throws on a length mismatch rather than returning false,
  // and the length of the expected token is not a secret.
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --------------------------------------------------------------------------
// Media types
//
// Extension to media type, from `mime-db` directly.
// --------------------------------------------------------------------------

// Extension to media type, straight from `mime-db`.
//
// This was `mime-types`, which is `mime-db` plus the table and the scoring
// below. Two reasons to own them instead:
//
//   * `mime-db` is what webpack already depends on, so a webpack project has
//     it installed either way. Going through `mime-types` added a package to
//     every install and a second version range over the same data.
//   * the `mimeTypes` option used to be applied by assigning to the shared
//     `mime-types` module's own table, which is process-wide: two middleware
//     instances accumulated into one map rather than keeping their own, and
//     anything else in the process using `mime-types` inherited whatever a
//     middleware had registered. A table per instance is what the option
//     always meant.
//
// The scoring is `jshttp/mime-types`' own, so an extension resolves to exactly
// what it did before — `test/mimeTypes.test.js` holds that to every extension
// in `mime-db`.

// Described here rather than imported from `@types/mime-db`, so the
// declarations this package publishes do not ask consumers for a package only
// its own build needs.
/** @typedef {{ source?: string, charset?: string, compressible?: boolean, extensions?: readonly string[] }} MimeDbEntry */

// Facets, from RFC 6838 section 3: a vendor or personal subtype is less
// official than a plain one.
/** @type {Record<string, number>} */
const FACET_SCORES = {
  "prs.": 100,
  "x-": 200,
  "x.": 300,
  "vnd.": 400,
  default: 900,
};

/** @type {Record<string, number>} */
const SOURCE_SCORES = {
  nginx: 10,
  apache: 20,
  iana: 40,
  // What `mime-db` added itself.
  default: 30,
};

/** @type {Record<string, number>} */
const TYPE_SCORES = {
  // `application/xml` over `text/xml`, `application/rtf` over `text/rtf`.
  application: 1,
  // `font/woff` over `application/font-woff`.
  font: 2,
  // `video/mp4` over `audio/mp4` over `application/mp4`, per RFC 4337.
  audio: 2,
  video: 3,
  default: 0,
};

const EXTRACT_TYPE_REGEXP = /^\s*([^;\s]*)(?:[;\s]|$)/;
const TEXT_TYPE_REGEXP = /^text\//i;

/**
 * How official a media type is. The higher the score the more it is preferred
 * where two types claim the same extension.
 * @param {string} mimeType the media type
 * @param {string=} source where `mime-db` got it from
 * @returns {number} the score
 */
function mimeScore(mimeType, source = "default") {
  if (mimeType === "application/octet-stream") {
    return 0;
  }

  const [type, subtype] = mimeType.split("/", 2);
  const facet = subtype.replace(/([.]|x-).*/, "$1");

  // All else equal, the shorter type wins.
  return (
    (FACET_SCORES[facet] || FACET_SCORES.default) +
    (SOURCE_SCORES[source] || SOURCE_SCORES.default) +
    (TYPE_SCORES[type] || TYPE_SCORES.default) +
    (1 - mimeType.length / 100)
  );
}

/** @type {{ db: Record<string, MimeDbEntry>, types: Record<string, string> } | undefined} */
let tables;

/**
 * The extension table, built once and only when something asks for a type.
 * `mime-db` is a megabyte of JSON, and a build that never serves a file over
 * HTTP — `writeToDisk` on its own, a plugin run — should not pay to parse it.
 * @returns {{ db: Record<string, MimeDbEntry>, types: Record<string, string> }} the database and the extension table
 */
function getTables() {
  if (tables) {
    return tables;
  }

  /** @type {Record<string, MimeDbEntry>} */
  const db = require("mime-db");

  /** @type {Record<string, string>} */
  const types = Object.create(null);

  for (const type of Object.keys(db)) {
    const { extensions } = db[type];

    if (!extensions || extensions.length === 0) {
      continue;
    }

    for (const extension of extensions) {
      const current = types[extension];

      types[extension] =
        (current ? mimeScore(current, db[current].source) : 0) >
        mimeScore(type, db[type].source)
          ? current
          : type;
    }
  }

  tables = { db, types };

  return tables;
}

/**
 * @typedef {object} MimeTypes
 * @property {(file: string) => string | false} lookup the media type an extension, a `.extension`, or a path resolves to
 * @property {(type: string) => string | false} charset the charset a media type is served as
 * @property {(str: string) => string | false} contentType a `Content-Type` value for a media type or an extension
 */

/**
 * The lookup an instance uses, with the `mimeTypes` option over the top of the
 * known extensions rather than written into them.
 * @param {Record<string, string>=} extra extension to media type, from the `mimeTypes` option
 * @returns {MimeTypes} the lookup
 */
function createMimeTypes(extra) {
  // Copied, not held: the option used to be spread into a table once, so the
  // object a caller passed stopped mattering the moment the middleware was
  // built, and two instances given the same object could not reach each
  // other through it. A null prototype so `constructor` and `toString` are
  // not extensions anything resolves to.
  const registered = extra
    ? Object.assign(Object.create(null), extra)
    : undefined;

  /**
   * The media type an extension, a `.extension`, or a whole path resolves to.
   * @param {string} file extension, `.extension`, or path
   * @returns {string | false} the media type, or false when none is known
   */
  const lookup = (file) => {
    if (!file || typeof file !== "string") {
      return false;
    }

    // The `x.` prefix makes one expression cover all three spellings:
    // `js`, `.js` and `/a/b.js`.
    const extension = path.extname(`x.${file}`).toLowerCase().slice(1);

    if (!extension) {
      return false;
    }

    // The option first: registering an extension is how it is overridden.
    if (registered && registered[extension] !== undefined) {
      return registered[extension];
    }

    return getTables().types[extension] || false;
  };

  /**
   * The charset a media type is served as, where one is known.
   * @param {string} type the media type
   * @returns {string | false} the charset, or false
   */
  const charset = (type) => {
    if (!type || typeof type !== "string") {
      return false;
    }

    const match = EXTRACT_TYPE_REGEXP.exec(type);
    const entry = match && getTables().db[match[1].toLowerCase()];

    if (entry && entry.charset) {
      return entry.charset;
    }

    // Text is UTF-8 unless `mime-db` says otherwise. Spelled the way
    // `mime-db` spells it, since this is returned to callers and not only
    // used to build a header.
    if (match && TEXT_TYPE_REGEXP.test(match[1])) {
      // eslint-disable-next-line unicorn/text-encoding-identifier-case
      return "UTF-8";
    }

    return false;
  };

  /**
   * A `Content-Type` value for a media type, an extension, or a path — the
   * type with its charset where there is one.
   * @param {string} str media type, extension, `.extension`, or path
   * @returns {string | false} the header value, or false when no type is known
   */
  const contentType = (str) => {
    if (!str || typeof str !== "string") {
      return false;
    }

    const type = str.includes("/") ? str : lookup(str);

    if (!type) {
      return false;
    }

    if (type.includes("charset")) {
      return type;
    }

    const found = charset(type);

    return found ? `${type}; charset=${found.toLowerCase()}` : type;
  };

  return { charset, contentType, lookup };
}

// --------------------------------------------------------------------------
// Client injection
//
// Putting the browser runtime and `HotModuleReplacementPlugin` into the
// compilation, so `hot` is the whole of what a configuration needs.
// --------------------------------------------------------------------------

/** @import { Compiler, Dependency, Module, ModuleGraph, NormalModule } from "webpack" */
/** @typedef {NonNullable<ReturnType<import("webpack").Compilation["entries"]["get"]>>} EntryData */
/** @typedef {Parameters<import("webpack").Compilation["dependencyFactories"]["get"]>[0]} DependencyConstructor */

/**
 * `webpack.dependencies.WorkerAndWorkletPlugin`, which webpack releases from
 * before its `additionalEntries` hook do not export.
 * @typedef {object} WorkerAndWorkletPlugin
 * @property {(compilation: import("webpack").Compilation) => { additionalEntries: { tap: (name: string, fn: (requests: string[]) => string[]) => void } }} getCompilationHooks hooks of the compilation
 */

/**
 * The browser runtime, as it is published. Resolved when it is needed rather
 * than at load, so requiring this module in a checkout that has not been built
 * does not throw.
 * @returns {string} absolute path to the client entry
 */
function clientEntry() {
  return path.join(__dirname, "..", "client", "index.js");
}

/**
 * Whether a compiler produces something a browser will run, which is the whole
 * of what decides where the client goes.
 *
 * `platform` answers it for every target webpack resolves one from: `web` is
 * true for `web`, `webworker`, `electron-renderer`, `electron-preload`, `nwjs`,
 * `deno` and a browserslist query, and false for `node`, `async-node`,
 * `electron-main` and a `nodeXX` version. A target that names no platform at
 * all — `target: false`, or a bare `es2020` — leaves nothing to go on and gets
 * no client; add the entry yourself there.
 * @param {Compiler} compiler compiler
 * @returns {boolean} true when the client belongs in this compilation
 */
function isWebTarget(compiler) {
  const { platform } = compiler;

  // Deno and Bun run no page, so a build for one of them alone gets no client;
  // Bun reports `web: false` already. A universal target that also runs in
  // one of them reports `null` here and still gets it for the browser, where
  // the client starts, while it stays off in Deno and Bun by itself.
  if (platform.deno === true) {
    return false;
  }

  // A universal target (`target: ["node", "web"]`) is `null` for both, which
  // `target: false` also is — hence the guard for it.
  // TODO drop the third clause once the `webpack` peer range starts at
  // ^5.108.0, which added `platform.universal`.
  return Boolean(
    platform.web ||
    platform.universal ||
    (compiler.options.target !== false &&
      platform.web === null &&
      platform.node === null),
  );
}

// How the hot client is asked for by package name. Exact, because the package
// exports other things under `client/` — `client/ws`, `client/overlay` — and
// none of those connects to anything.
const CLIENT_PACKAGE_REQUEST = "webpack-dev-middleware/client";

// The same file asked for by path: as published, and as it is in this
// repository, which is how its own tests reach it.
const CLIENT_FILES = [
  path.join(__dirname, "..", "client", "index.js"),
  path.join(__dirname, "..", "client-src", "index.js"),
];

/**
 * Whether one entry request is this package's client.
 * @param {string} request an entry request
 * @param {string} context the compilation's context, which relative requests are resolved against
 * @returns {boolean} true when the request is the client
 */
function isClientRequest(request, context) {
  // A query belongs to the client, not to which file it is.
  const [resource] = request.split("?", 1);

  if (resource === CLIENT_PACKAGE_REQUEST) {
    return true;
  }

  // Resolved and compared as a path rather than by how it ends: a project's
  // own `./src/client/index.js` is a common application entry and has nothing
  // to do with this package.
  return CLIENT_FILES.includes(path.resolve(context, resource));
}

/**
 * Which of a compilation's entry points do not pull the client in, read once
 * its entries are all there — from the configuration, an `entry` function and
 * other plugins alike.
 *
 * Per entry point, because they are separate pages: a build with `landing` and
 * `dashboard` where only `landing` has the client still needs one in
 * `dashboard`, or that page connects to nothing.
 * @param {import("webpack").Compilation} compilation compilation, after `make`
 * @returns {string[] | null} the names that need one, or null when an entry every entry point gets has it already
 */
function entriesWithoutClient(compilation) {
  const { context } = compilation.compiler;
  /**
   * @param {Dependency} dependency an entry dependency
   * @returns {boolean} true when it is the client
   */
  const isClient = (dependency) => {
    const module = /** @type {NormalModule | null} */ (
      compilation.moduleGraph.getModule(dependency)
    );
    const { request } = /** @type {Dependency & { request?: string }} */ (
      dependency
    );

    // What it resolved to, which sees through an alias or a loader, and what
    // was asked for, which is all a lazily compiled entry has to go on.
    return Boolean(
      (module &&
        typeof module.resource === "string" &&
        CLIENT_FILES.includes(module.resource.split("?", 1)[0])) ||
      (typeof request === "string" && isClientRequest(request, context)),
    );
  };
  // Rspack keeps no entry every entry point gets.
  const { globalEntry } = compilation;

  if (globalEntry && globalEntry.dependencies.some(isClient)) {
    return null;
  }

  return [...compilation.entries]
    .filter(([, data]) => !data.dependencies.some(isClient))
    .map(([name]) => name);
}

// What the middleware taps webpack's hooks as.
const HOT_PLUGIN_NAME = "webpack-dev-middleware";

// Source types known to emit no script. Any other, such as a shared or remote
// module's own (which webpack before 5.106 reports alone), counts as one.
const NON_SCRIPT_SOURCE_TYPES = new Set([
  "css",
  "css-import",
  "css-text",
  "css-url",
  "asset",
  "asset-url",
]);

/**
 * @param {ReadonlySet<string>} types a module's source types
 * @returns {boolean} true unless every one is known to emit no script
 */
function hasScriptSourceType(types) {
  return [...types].some((type) => !NON_SCRIPT_SOURCE_TYPES.has(type));
}

/**
 * Whether a module builds JavaScript. A shared or remote module names its own
 * source types, yet builds JavaScript; one whose types follow the modules that
 * import it, as a stylesheet's do, may hold stale ones when a rebuild keeps it.
 * @param {Module} module module
 * @param {ModuleGraph} moduleGraph the compilation's module graph
 * @returns {boolean} true unless it surely builds none
 */
function buildsJavaScript(module, moduleGraph) {
  // Rspack's modules have no source types to read.
  if (typeof module.getSourceTypes !== "function") {
    return true;
  }

  const referenced =
    typeof module.getReferencedSourceTypes === "function"
      ? module.getReferencedSourceTypes()
      : undefined;

  if (referenced) {
    return hasScriptSourceType(referenced);
  }

  const types =
    typeof module.getSourceBasicTypes === "function"
      ? module.getSourceBasicTypes()
      : module.getSourceTypes();

  if (hasScriptSourceType(types)) {
    return true;
  }

  if (typeof module.getReferencedSourceTypes === "function") {
    return false;
  }

  // Before webpack 5.108 such types stay cached across rebuilds: a script
  // importing the module, not a stylesheet, means it builds JavaScript now.
  for (const { originModule } of moduleGraph.getIncomingConnections(module)) {
    if (
      originModule &&
      !String(originModule.type).startsWith("css") &&
      originModule.getSourceTypes().has("javascript")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * The entry points a page's scripts make, for each page `wanted` picks: such
 * a script gets the client for its page.
 * @param {import("webpack").Compilation} compilation compilation, after `make`
 * @param {(name: string) => boolean} wanted which entry points get the client
 * @returns {Set<string>} the scripts' entry names
 */
function pageScriptEntries(compilation, wanted) {
  /** @type {Set<string>} */
  const scripts = new Set();

  for (const [name, { dependencies }] of compilation.entries) {
    for (const dependency of dependencies) {
      const module = compilation.moduleGraph.getModule(dependency);
      const htmlEntries = module?.buildInfo?.htmlEntries;

      if (!htmlEntries || !wanted(name)) {
        continue;
      }

      for (const kind of ["script", "script-module"]) {
        for (const script of htmlEntries[kind] || []) {
          if (typeof script?.entryName === "string") {
            scripts.add(script.entryName);
          }
        }
      }
    }
  }

  return scripts;
}

/**
 * The entry points holding the runtime of one `wanted` picks that depends on
 * others: those it depends on, followed to the ones depending on none.
 * @param {import("webpack").Compilation} compilation compilation, after `make`
 * @param {(name: string) => boolean} wanted which entry points get the client
 * @returns {Set<string>} their names
 */
function runtimeEntries(compilation, wanted) {
  /** @type {Set<string>} */
  const runtimes = new Set();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const queue = [];

  // What every entry point gets, as a global entry's scripts, runs in each.
  const { globalEntry } = compilation;
  const shared = globalEntry
    ? [...globalEntry.dependencies, ...globalEntry.includeDependencies]
    : [];

  for (const [name, entry] of compilation.entries) {
    if (!entry.options.dependOn || !wanted(name)) {
      continue;
    }

    // A stylesheet's or an asset's entry point runs nothing a client serves.
    const runs = [
      ...entry.dependencies,
      ...entry.includeDependencies,
      ...shared,
    ].some((dependency) => {
      const module = compilation.moduleGraph.getModule(dependency);

      return (
        module &&
        (module.buildInfo?.htmlEntries ||
          buildsJavaScript(module, compilation.moduleGraph))
      );
    });

    if (runs) {
      queue.push(...entry.options.dependOn);
    }
  }

  while (queue.length > 0) {
    const name = /** @type {string} */ (queue.pop());

    if (seen.has(name)) {
      continue;
    }

    seen.add(name);

    const dependOn = compilation.entries.get(name)?.options.dependOn;

    if (dependOn) {
      queue.push(...dependOn);
    } else {
      runtimes.add(name);
    }
  }

  return runtimes;
}

/**
 * Add the client through webpack's `RuntimeEntryPlugin`, which places it once
 * per runtime wherever an entry point runs JavaScript, and gives a page with
 * no script of its own one running it.
 * @param {Compiler} compiler compiler
 * @param {string} entry the client request
 * @param {() => void} nothingAdded what to say when every entry point already had it
 * @param {HotOptions["entries"]=} entries which entry points get the client, every one when left out
 */
function addClientWithRuntimeEntryPlugin(
  compiler,
  entry,
  nothingAdded,
  entries,
) {
  /** @type {(name: string) => boolean} */
  const wanted =
    typeof entries === "function"
      ? (name) => Boolean(entries(name))
      : Array.isArray(entries)
        ? (name) => entries.includes(name)
        : () => true;
  /**
   * What decides, per compilation, who gets the client.
   * @type {WeakMap<import("webpack").Compilation, { without: Set<string> | null, scripts: Set<string>, runtimes: Set<string>, added: boolean }>}
   */
  const decisions = new WeakMap();
  /**
   * @param {import("webpack").Compilation} compilation compilation, after `make`
   * @returns {{ without: Set<string> | null, scripts: Set<string>, runtimes: Set<string>, added: boolean }} what decides who gets the client
   */
  const decide = (compilation) => {
    let decision = decisions.get(compilation);

    if (decision === undefined) {
      const without = entriesWithoutClient(compilation);

      decision = {
        without: without && new Set(without),
        // A page `hot.entries` chooses hands the choice to the scripts it loads.
        scripts:
          entries === undefined
            ? new Set()
            : pageScriptEntries(compilation, wanted),
        // webpack gives an entry point with `dependOn` nothing: the one holding
        // its runtime gets the client for it.
        runtimes:
          entries === undefined
            ? new Set()
            : runtimeEntries(compilation, wanted),
        added: false,
      };
      decisions.set(compilation, decision);
    }

    return decision;
  };
  const { RuntimeEntryPlugin } = compiler.webpack;

  new RuntimeEntryPlugin(compiler.context, entry, {
    filter: (
      /** @type {string} */ name,
      /** @type {import("webpack").Compilation} */ compilation,
    ) => {
      const decision = decide(compilation);
      // One holding the client already, as one the developer added, or an
      // entry every entry point gets, needs no second copy.
      const add =
        decision.without !== null &&
        decision.without.has(name) &&
        (wanted(name) ||
          decision.scripts.has(name) ||
          decision.runtimes.has(name));

      if (add) {
        decision.added = true;
      }

      return add;
    },
  }).apply(compiler);

  compiler.hooks.thisCompilation.tap(HOT_PLUGIN_NAME, (compilation) => {
    // After the plugin has placed the client.
    compilation.hooks.seal.tap(HOT_PLUGIN_NAME, () => {
      if (decide(compilation).added) {
        return;
      }

      // A stylesheet or an asset is left without on purpose. An entry every
      // entry point gets, as a client added by hand, gives each one a script.
      const { globalEntry } = compilation;
      const runsScript = [
        ...compilation.entries.values(),
        ...(globalEntry ? [globalEntry] : []),
      ].some(({ dependencies, includeDependencies }) =>
        [...dependencies, ...includeDependencies].some((dependency) => {
          const module = compilation.moduleGraph.getModule(dependency);

          return module && buildsJavaScript(module, compilation.moduleGraph);
        }),
      );

      if (runsScript) {
        nothingAdded();
      }
    });
  });
}

/**
 * Add the client to a compiler's entry points that lack it, decided for each
 * build once its entries are all there: an `entry` function, an alias and the
 * entries other plugins add are seen as they are, not guessed from the
 * configuration.
 * @param {Compiler} compiler compiler
 * @param {string | undefined} entry the client request, or undefined when the built-in client cannot be added
 * @param {{ cannotAdd: () => void, nothingAdded: () => void }} report what to say when an entry point is left without the client, or when every one already had it
 * @param {HotOptions["entries"]=} entries which entry points get the client, every one when left out
 */
function addClientPerCompilation(compiler, entry, report, entries) {
  // A page's entry point gets the client; one that is not a page — a service
  // worker, which loads no chunk after it is installed and has no page to
  // update — is left out by naming the others.
  /** @type {(name: string) => boolean} */
  const wanted =
    typeof entries === "function"
      ? (name) => Boolean(entries(name))
      : Array.isArray(entries)
        ? (name) => entries.includes(name)
        : () => true;

  if (entry !== undefined) {
    // What `EntryPlugin` registers for each compilation, which a configuration
    // with no entry, as `entry: {}`, applies none of: without it the client's
    // entry has no factory to be built with. Rspack keeps no such map.
    const EntryDependency = /** @type {DependencyConstructor} */ (
      compiler.webpack.EntryPlugin.createDependency(entry, { name: undefined })
        .constructor
    );

    compiler.hooks.compilation.tap(
      HOT_PLUGIN_NAME,
      (compilation, { normalModuleFactory }) => {
        const { dependencyFactories } = compilation;

        if (dependencyFactories && !dependencyFactories.has(EntryDependency)) {
          dependencyFactories.set(EntryDependency, normalModuleFactory);
        }
      },
    );
  }

  compiler.hooks.finishMake.tapAsync(HOT_PLUGIN_NAME, (compilation, done) => {
    // A child compiler's compilation, such as html-webpack-plugin's, is not a
    // page.
    if (compilation.compiler !== compiler) {
      done();

      return;
    }

    const names = [...compilation.entries.keys()];
    // An HTML entry point — `entry: "./index.html"`, or the page
    // `output.html` makes for one — is a page, not code: the scripts it loads
    // are entry points of their own, and those get the client. Given one, the
    // page would emit a script under the name its own script already has.
    const pages = new Set(
      names.filter((name) => {
        const { dependencies } = /** @type {EntryData} */ (
          compilation.entries.get(name)
        );

        return (
          dependencies.length > 0 &&
          dependencies.every((dependency) => {
            const module = compilation.moduleGraph.getModule(dependency);

            return (
              module &&
              typeof module.type === "string" &&
              module.type.startsWith("html")
            );
          })
        );
      }),
    );
    // An entry point another one depends on holds the runtime they share.
    /** @type {Set<string>} */
    const dependedOn = new Set();

    for (const name of names) {
      const { dependOn } = /** @type {EntryData} */ (
        compilation.entries.get(name)
      ).options;

      for (const base of dependOn || []) {
        dependedOn.add(base);
      }
    }

    // An entry point that builds no JavaScript — a stylesheet, as `.css` or
    // the one a page links, or an asset — has no script for a page to load,
    // and given the client it would emit one nobody loads. One that others
    // depend on still gets it: their runtime is in its script.
    /**
     * @param {Dependency[]} dependencies an entry's dependencies
     * @returns {boolean} true when each resolved to a module building no script
     */
    const allBuildNoScript = (dependencies) =>
      dependencies.every((dependency) => {
        const module = compilation.moduleGraph.getModule(dependency);

        return module && !buildsJavaScript(module, compilation.moduleGraph);
      });
    // What every entry point holds besides its own, as `EntryPlugin` with no
    // name adds: a script there gives each one a script.
    const { globalEntry } = compilation;
    const globalBuildsNoScript =
      !globalEntry ||
      allBuildNoScript([
        ...globalEntry.dependencies,
        ...globalEntry.includeDependencies,
      ]);
    const withoutScript = new Set(
      names.filter((name) => {
        const { dependencies, includeDependencies } = /** @type {EntryData} */ (
          compilation.entries.get(name)
        );

        return (
          globalBuildsNoScript &&
          !dependedOn.has(name) &&
          dependencies.length > 0 &&
          allBuildNoScript([...dependencies, ...includeDependencies])
        );
      }),
    );
    // A page `hot.entries` chooses hands the choice to the scripts it loads.
    /** @type {Set<string>} */
    const pageScripts = new Set();

    if (entries !== undefined) {
      for (const page of pages) {
        if (!wanted(page)) {
          continue;
        }

        const { dependencies } = /** @type {EntryData} */ (
          compilation.entries.get(page)
        );

        for (const dependency of dependencies) {
          const module = compilation.moduleGraph.getModule(dependency);
          const htmlEntries =
            module && module.buildInfo && module.buildInfo.htmlEntries;

          for (const kind of ["script", "script-module"]) {
            for (const script of (htmlEntries && htmlEntries[kind]) || []) {
              if (script && typeof script.entryName === "string") {
                pageScripts.add(script.entryName);
              }
            }
          }
        }
      }
    }

    const withoutClient = entriesWithoutClient(compilation);
    const missing =
      withoutClient &&
      withoutClient.filter(
        (name) =>
          !pages.has(name) &&
          !withoutScript.has(name) &&
          (wanted(name) || pageScripts.has(name)),
      );
    // No entry point at all, as with `entry: {}`, is one without the client
    // too: it goes in as an entry every entry point gets, as an entry a plugin
    // adds later would.
    // Rspack builds no entry it was not configured with, and panics on one
    // added to a build that has none, so there it is left without, as before.
    const needsClient =
      missing !== null &&
      (missing.length > 0 ||
        (names.length === 0 && Boolean(compilation.dependencyFactories)));

    if (entry === undefined || !needsClient) {
      if (entry === undefined && needsClient) {
        report.cannotAdd();
      } else if (
        entry !== undefined &&
        // A stylesheet or an asset is left without on purpose.
        names.some((name) => !withoutScript.has(name))
      ) {
        report.nothingAdded();
      }

      done();

      return;
    }

    // None has it: one entry every entry point gets. Some have it: a global
    // one would give those a second copy, so the others are named — as they
    // are when `hot.entries` chooses, so the ones it leaves out get none.
    const targets =
      /** @type {string[]} */ (missing).length === names.length &&
      entries === undefined
        ? [undefined]
        : /** @type {string[]} */ (missing);

    Promise.all(
      targets.map(
        (name) =>
          new Promise((resolve, reject) => {
            const dependency = compiler.webpack.EntryPlugin.createDependency(
              entry,
              { name },
            );

            compilation.addEntry(
              compiler.context,
              dependency,
              { name },
              (error) => {
                if (error) {
                  reject(error);

                  return;
                }

                // `addEntry` appends, but the client must run before the
                // entry's own modules: the last one gives a library its
                // exports, and an error thrown by the app would stop a client
                // that comes after it. A global entry already runs first.
                const dependencies =
                  name === undefined
                    ? undefined
                    : compilation.entries.get(name)?.dependencies;
                const index = dependencies
                  ? dependencies.indexOf(dependency)
                  : -1;

                if (dependencies && index > 0) {
                  dependencies.splice(index, 1);
                  dependencies.unshift(dependency);
                }

                resolve(undefined);
              },
            );
          }),
      ),
    ).then(() => done(), done);
  });
}

// Which `client` values the overlay reads as a filter rather than a flag. A
// function cannot travel as JSON, so it goes as its source and the client
// rebuilds it — the same encoding webpack-dev-server has always used.
const OVERLAY_FILTERS = ["errors", "warnings", "runtimeErrors"];

/**
 * Whether source can stand where the client puts it — after `var callback =`.
 * Compiled rather than run: nothing in it is executed here.
 * @param {string} source a function's source
 * @returns {boolean} true when it is an expression
 */
function isExpression(source) {
  try {
    // eslint-disable-next-line no-new-func
    const compiled = new Function(`var callback = ${source}`);

    return typeof compiled === "function";
  } catch {
    return false;
  }
}

/**
 * A filter as source the client can rebuild from.
 *
 * An arrow function and a `function` both stringify to something that can be
 * assigned; a method shorthand — `overlay: { errors(message) {} }` — does not,
 * and would have gone over as `errors(message) {}` for the client to choke on.
 * Making it a function expression is the whole of the difference.
 * @param {string} option which filter it is, for the error
 * @param {{ toString: () => string }} filter the function given
 * @returns {string} source the client can assign
 */
function filterSource(option, filter) {
  const source = filter.toString();

  if (isExpression(source)) {
    return source;
  }

  if (isExpression(`function ${source}`)) {
    return `function ${source}`;
  }

  // Said here rather than left for the browser: this is a configuration
  // mistake, and the stack in a page would point at the client instead.
  throw new Error(
    `The 'hot.client.overlay.${option}' function could not be serialized for the browser. Write it as a function expression or an arrow function.`,
  );
}

/**
 * The browser options, as the client reads them from its resource query.
 * @param {HotClientOptions | undefined} client the `hot.client` option
 * @param {string=} resolvedPath the path the endpoint is served at
 * @returns {Record<string, string>} query parameters
 */
function clientQuery(client, resolvedPath) {
  /** @type {Record<string, string>} */
  const query = {};

  if (!client) {
    return query;
  }

  for (let [key, value] of Object.entries(client)) {
    // A url given in parts replaces the resolved path in the query outright,
    // so the part it leaves out has to be carried over rather than left to the
    // client's own default — which is the same path only until someone sets
    // `hot.path`, and then quietly is not.
    if (
      key === "url" &&
      resolvedPath &&
      typeof value === "object" &&
      value !== null &&
      // Empty counts as not said: the client resolves it from its own default
      // rather than from this server's path, which is the same silent
      // mismatch an absent one would cause.
      (!("pathname" in value) ||
        value.pathname === undefined ||
        value.pathname === "")
    ) {
      value = { ...value, pathname: resolvedPath };
    }

    if (typeof value === "undefined") {
      continue;
    }

    const isObject = typeof value === "object" && value !== null;

    if (key === "overlay" && typeof value === "object" && value !== null) {
      /** @type {Record<string, unknown>} */
      const overlay = {};

      for (const [option, setting] of Object.entries(value)) {
        overlay[option] =
          OVERLAY_FILTERS.includes(option) && typeof setting === "function"
            ? encodeURIComponent(filterSource(option, setting))
            : setting;
      }

      query.overlay = JSON.stringify(overlay);
      continue;
    }

    // An option that may be an object goes over as JSON, which is the shape
    // the client parses it back out of. `String(value)` would hand it
    // `"[object Object]"`, which parses as nothing and is then read as a
    // boolean, so the object's contents would be dropped in silence.
    //
    // `Infinity` is how "keep trying" is said in node, and JSON has no way to
    // say it: `JSON.stringify` writes `null`, which the client drops, so a
    // server asking for endless retries would get the default number instead.
    // The largest integer a number holds exactly is as endless as a page lasts.
    //
    // For `retries` only. A `timeout` is also the delay handed to `setTimeout`,
    // which wraps above 2^31 - 1 milliseconds and would fire at once — so an
    // infinite one is left to become `null`, and dropped, rather than turned
    // into a delay that reconnects in a loop.
    query[key] =
      typeof value === "object" &&
      key === "connect" &&
      "retries" in value &&
      value.retries === Infinity
        ? JSON.stringify({
            ...value,
            retries: Number.MAX_SAFE_INTEGER,
          })
        : isObject
          ? JSON.stringify(value)
          : String(value);
  }

  return query;
}

/**
 * The two transports the bundled client speaks. Anything else given as
 * `hot.client.transport` names a module of someone else's that speaks for it.
 * @type {readonly string[]}
 */
const BUILT_IN_CLIENT_TRANSPORTS = ["sse", "ws"];

/**
 * Where a client transport of someone else's lives. Looked up from the
 * project first, where a bare package name is installed, and then from here,
 * so an absolute path or a package this one can see works as well.
 * @param {string} request what `hot.client.transport` named
 * @param {string} context the compilation's context
 * @returns {string} the resolved module
 */
function resolveClientTransport(request, context) {
  try {
    return require.resolve(request, { paths: [context] });
  } catch {
    try {
      return require.resolve(request);
    } catch {
      throw new Error(
        `'hot.client.transport' must be 'sse', 'ws', or a module that exports a client class, but '${request}' could not be resolved from '${context}'.`,
      );
    }
  }
}

/**
 * Put the hot runtime into the compilation, so enabling `hot` is the whole of
 * what a developer has to do: no entry to add, no `HotModuleReplacementPlugin`
 * to remember, no configuration to change.
 *
 * The client is given the endpoint, the transport and the browser options
 * through its resource query, so it agrees with the server by construction
 * rather than by the developer keeping two settings in step.
 */

/**
 * @param {Compiler[]} compilers compilers to modify
 * @param {{ path: string, transport: NonNullable<HotOptions["transport"]>, inject?: HotOptions["inject"], entries?: HotOptions["entries"], client?: HotClientOptions, token?: string | false, tokenRequired?: boolean }} options resolved hot options
 * @param {Logger} logger logger
 */
function injectHotClient(compilers, options, logger) {
  // What goes into the compilation: the runtime in the page, which is this
  // package's client and its overlay, and `HotModuleReplacementPlugin`, which
  // is webpack's hot logic. Both by default; either one, for a page that wires
  // the other itself; or nothing.
  const inject = options.inject || "all";

  if (inject === "none") {
    return;
  }

  const addsClient = inject === "all" || inject === "client";
  const addsPlugin = inject === "all" || inject === "plugin";
  /** @type {HotClientOptions | undefined} */
  const clientOptions = options.client;

  let warnedAboutTransport = false;
  let warnedAboutToken = false;

  // A transport of your own carries whatever protocol you wrote it to carry,
  // so the built-in client cannot be added for it; said once, not per build.
  const warnAboutTransport = () => {
    if (warnedAboutTransport) {
      return;
    }

    warnedAboutTransport = true;
    logger.warn(
      `'hot.transport' is a function, so no client was added: the built-in one speaks Server-Sent Events and WebSocket, not a transport of your own. Set 'hot.client.transport' if yours speaks one of them, or add an entry for the client that speaks it${addsPlugin ? " — 'HotModuleReplacementPlugin' is still applied for you" : ""}, and 'hot.inject: "${addsPlugin ? "plugin" : "none"}"' silences this.`,
    );
  };

  // A token only reaches the browser on the client entry this adds, so a
  // required one with none added refuses every client. Said rather than left
  // as a \`403\` with no explanation, once — and without the token itself in
  // it: a minted one is different every run, so printing it would invite
  // pasting a value that is already stale, and infrastructure warnings travel
  // into CI output, where a secret has no business being.
  const warnAboutToken = () => {
    if (!options.token || options.tokenRequired === false || warnedAboutToken) {
      return;
    }

    warnedAboutToken = true;
    logger.warn(
      "'hot.token' requires a token on the endpoint, but no client entry was added to hand one over, so every client will be refused. Put 'token=<the token>' on the query of the client you added yourself, reading it from the middleware's 'token' property, or set a fixed 'hot.token' both sides know — or 'hot.token: false' to require none.",
    );
  };

  // What the developer set in node, which wins over everything below it: these
  // are the same options the query carries, so either spelling reaches the
  // runtime and the one written by hand is the one that counts.
  const client = clientQuery(clientOptions, options.path);

  // A client transport of someone else's: a module exporting a class with the
  // same shape as the built-in two, handed to the runtime through
  // `__webpack_dev_server_client__`, which it uses in place of its own. What
  // goes on the query is the wire the endpoint serves, since the runtime still
  // works out the connection url and how to hold it open from that.
  /** @type {string | undefined} */
  const customClientTransport =
    client.transport && !BUILT_IN_CLIENT_TRANSPORTS.includes(client.transport)
      ? client.transport
      : undefined;

  if (customClientTransport) {
    client.transport =
      typeof options.transport === "string" ? options.transport : "ws";
  }

  // A transport of your own carries whatever protocol you wrote it to carry,
  // and the built-in client speaks two. When yours speaks one of them,
  // `hot.client.transport` says which and the client is added as usual;
  // without that there is nothing to point it at, so the client is yours to
  // add — the plugin below still is not.
  /** @type {string | undefined} */
  const transport =
    typeof options.transport === "function"
      ? client.transport
      : options.transport;

  // Overriding the transport is for a client that talks to something else, so
  // it comes with an endpoint of its own. Without one it is pointed straight
  // back at this middleware speaking the wrong protocol, which is a page that
  // silently never connects. A client module of someone else's says for
  // itself what it speaks.
  if (
    typeof options.transport === "string" &&
    !customClientTransport &&
    client.transport &&
    client.transport !== options.transport &&
    !client.url
  ) {
    logger.warn(
      `'hot.client.transport' is '${client.transport}' while the endpoint serves '${options.transport}', so the client will not connect. Set them to the same thing, or give 'hot.client.url' the endpoint that does speak '${client.transport}'.`,
    );
  }

  for (const compiler of compilers) {
    const { webpack } = compiler;
    // The client goes only where a browser will run it. The plugin goes
    // wherever the middleware serves a compilation from, since `module.hot`
    // is what a server bundle hot-reloads itself with too — through
    // `webpack/hot/poll` or `webpack/hot/signal` — and a project relying on
    // `hot` to apply it has no plugin of its own to fall back to.
    const isWeb = addsClient && isWebTarget(compiler);

    if (isWeb) {
      if (customClientTransport) {
        new webpack.ProvidePlugin({
          __webpack_dev_server_client__: resolveClientTransport(
            customClientTransport,
            compiler.context,
          ),
        }).apply(compiler);
      }

      /** @type {string | undefined} */
      let entry;

      if (transport !== undefined) {
        // The endpoint and the transport the middleware resolved, and the
        // compilation's name so each bundle's client reports only its own
        // builds — without that a page shows an overlay for a build error in
        // code it does not contain. All three are defaults: `hot.client`
        // carries the same options and is spread over them.
        const { name: compilationName } = compiler.options;
        /** @type {Record<string, string>} */
        const query = { url: options.path, transport };

        if (options.token) {
          query.token = options.token;
        }

        if (compilationName) {
          query.name = compilationName;
        }

        const search = new URLSearchParams({ ...query, ...client }).toString();

        entry = `${clientEntry()}?${search}`;

        // An entry reaches the page, never a `new Worker(...)` it starts, so
        // each worker gets the client through webpack's own hook. Older
        // webpack has no hook, and its workers stay without a client.
        // Rspack has no `dependencies` here at all.
        const workerPlugin =
          /** @type {{ dependencies?: { WorkerAndWorkletPlugin?: WorkerAndWorkletPlugin } }} */ (
            webpack
          ).dependencies?.WorkerAndWorkletPlugin;

        if (workerPlugin) {
          const workerEntry = entry;

          compiler.hooks.thisCompilation.tap(HOT_PLUGIN_NAME, (compilation) => {
            workerPlugin
              .getCompilationHooks(compilation)
              .additionalEntries.tap(HOT_PLUGIN_NAME, (requests) => [
                ...requests,
                workerEntry,
              ]);
          });
        }
      }

      // webpack places the client itself since it has `RuntimeEntryPlugin`.
      // TODO(next major): require that webpack and drop `addClientPerCompilation`.
      if (entry !== undefined && compiler.webpack.RuntimeEntryPlugin) {
        addClientWithRuntimeEntryPlugin(
          compiler,
          entry,
          warnAboutToken,
          options.entries,
        );
      } else {
        addClientPerCompilation(
          compiler,
          entry,
          {
            cannotAdd: warnAboutTransport,
            nothingAdded: warnAboutToken,
          },
          options.entries,
        );
      }
    }

    // Applying a build to the page by reloading it, or not at all, has no use
    // for the HMR runtime, which would only add to the bundle. It is left out
    // when `hot.client.apply` says so, and whatever the mode when `hot.inject`
    // leaves the plugin to the developer; a plugin written into the
    // configuration is the developer's and stays.
    // The mode is the injected client's, so it only counts when one is added.
    const needsHmr =
      addsPlugin &&
      (!addsClient ||
        !clientOptions ||
        (clientOptions.apply !== "reload" &&
          clientOptions.apply !== "nothing"));

    const hmrPluginExists = compiler.options.plugins.some(
      (plugin) =>
        plugin && plugin.constructor === webpack.HotModuleReplacementPlugin,
    );

    if (hmrPluginExists) {
      if (needsHmr) {
        logger.warn(
          "'hot' applies HotModuleReplacementPlugin for you — it does not need to be in the webpack configuration as well.",
        );
      }
    } else if (needsHmr) {
      new webpack.HotModuleReplacementPlugin().apply(compiler);
    }
  }

  // Known now when no compilation can get the client at all: not the web,
  // `hot.inject` without the client, or a transport the built-in one cannot
  // speak. Otherwise known once a build finds every page wired its own.
  if (
    compilers.every((compiler) => !(addsClient && isWebTarget(compiler))) ||
    transport === undefined
  ) {
    warnAboutToken();
  }
}

module.exports.CORS_LOCAL_ORIGINS = CORS_LOCAL_ORIGINS;
module.exports.HOT_DEFAULT_TOKEN = HOT_DEFAULT_TOKEN;
module.exports.applyCors = applyCors;
module.exports.buildsJavaScript = buildsJavaScript;
module.exports.clientQuery = clientQuery;
module.exports.createMimeTypes = createMimeTypes;
module.exports.createMultipartByteranges = createMultipartByteranges;
module.exports.createReadStreamOrReadFile = createReadStreamOrReadFile;
module.exports.destroyStream = destroyStream;
module.exports.escapeHtml = escapeHtml;
module.exports.etag = etag;
module.exports.filterSource = filterSource;
module.exports.finish = finish;
module.exports.getHeadersSent = getHeadersSent;
module.exports.getOutgoing = getOutgoing;
module.exports.getRequestHeader = getRequestHeader;
module.exports.getRequestMethod = getRequestMethod;
module.exports.getRequestURL = getRequestURL;
module.exports.getResponseHeader = getResponseHeader;
module.exports.getResponseHeaders = getResponseHeaders;
module.exports.getStatusCode = getStatusCode;
module.exports.getValueContentRangeHeader = getValueContentRangeHeader;
module.exports.initState = initState;
module.exports.injectHotClient = injectHotClient;
module.exports.isConnectionClosed = isConnectionClosed;
module.exports.isSameOrigin = isSameOrigin;
module.exports.isTokenValid = isTokenValid;
module.exports.isUpgradeAllowed = isUpgradeAllowed;
module.exports.isWebTarget = isWebTarget;
module.exports.matchOrigin = matchOrigin;
module.exports.memorize = memorize;
module.exports.mimeScore = mimeScore;
module.exports.nodeReadableToWebStream = nodeReadableToWebStream;
module.exports.parseHttpDate = parseHttpDate;
module.exports.parseRange = parseRange;
module.exports.parseTokenList = parseTokenList;
module.exports.pathMatch = pathMatch;
module.exports.pipe = pipe;
module.exports.removeResponseHeader = removeResponseHeader;
module.exports.resolveCors = resolveCors;
module.exports.resolveToken = resolveToken;
module.exports.send = send;
module.exports.setResponseHeader = setResponseHeader;
module.exports.setState = setState;
module.exports.setStatusCode = setStatusCode;
