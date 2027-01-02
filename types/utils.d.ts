export { CORS_LOCAL_ORIGINS };
export { HOT_DEFAULT_TOKEN };
export { applyCors };
export { buildsJavaScript };
export { clientQuery };
export { createMimeTypes };
export { createMultipartByteranges };
export { createReadStreamOrReadFile };
export { destroyStream };
export { escapeHtml };
export { etag };
export { filterSource };
export { finish };
export { getHeadersSent };
export { getOutgoing };
export { getRequestHeader };
export { getRequestMethod };
export { getRequestURL };
export { getResponseHeader };
export { getResponseHeaders };
export { getStatusCode };
export { getValueContentRangeHeader };
export { initState };
export { injectHotClient };
export { isConnectionClosed };
export { isSameOrigin };
export { isTokenValid };
export { isUpgradeAllowed };
export { isWebTarget };
export { matchOrigin };
export { memorize };
export { mimeScore };
export { nodeReadableToWebStream };
export { parseHttpDate };
export { parseRange };
export { parseTokenList };
export { pathMatch };
export { pipe };
export { removeResponseHeader };
export { resolveCors };
export { resolveToken };
export { send };
export { setResponseHeader };
export { setState };
export { setStatusCode };
import type {
  IncomingMessage,
  ServerResponse,
  OutputFileSystem,
  Logger,
} from "./middleware.js";
/**
 * @param {string} string raw HTML
 * @returns {string} escaped HTML
 */
declare function escapeHtml(string: string): string;
import type { Stats, ReadStream } from "fs";
/** @import { Stats, ReadStream } from "fs" */
/**
 * Parse an HTTP Date into a number.
 * @param {string} date date
 * @returns {number} timestamp
 */
declare function parseHttpDate(date: string): number;
export type Range = {
  start: number;
  end: number;
};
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
declare function parseRange(
  size: number,
  str: string,
  options?:
    | {
        combine?: boolean;
      }
    | undefined,
): -1 | -2 | Range[];
/**
 * @param {"bytes"} type type
 * @param {number} size size
 * @param {Range=} range range
 * @returns {string} value of content range header
 */
declare function getValueContentRangeHeader(
  type: "bytes",
  size: number,
  range?: Range | undefined,
): string;
/**
 * Create a simple ETag.
 * @param {Buffer | ReadStream | Stats} entity entity
 * @returns {Promise<{ hash: string }>} etag
 */
declare function etag(entity: Buffer | ReadStream | Stats): Promise<{
  hash: string;
}>;
/**
 * @template {[string, ...unknown[]]} Args
 * @template T
 * @param {(...args: Args) => T} fn memorized function
 * @param {({ cache?: Map<string, { data: T }>, maxSize?: number } | undefined)=} cache cache
 * @param {((value: T) => T)=} callback callback
 * @returns {(...args: Args) => T} new function
 * @throws {TypeError} when `maxSize` is not a positive integer
 */
declare function memorize<Args extends [string, ...unknown[]], T>(
  fn: (...args: Args) => T,
  {
    cache,
    maxSize,
  }?:
    | (
        | {
            cache?: Map<
              string,
              {
                data: T;
              }
            >;
            maxSize?: number;
          }
        | undefined
      )
    | undefined,
  callback?: ((value: T) => T) | undefined,
): (...args: Args) => T;
/**
 * Parse a HTTP token list.
 * @param {string} str str
 * @returns {string[]} tokens
 */
declare function parseTokenList(str: string): string[];
export type ExpectedIncomingMessage = {
  /**
   * get header extra method
   */
  getHeader?: ((name: string) => string | string[] | undefined) | undefined;
  /**
   * get method extra method
   */
  getMethod?: (() => string | undefined) | undefined;
  /**
   * get URL extra method
   */
  getURL?: (() => string | undefined) | undefined;
  /**
   * an extra option for `fastify` (and `@fastify/express`) to get original URL
   */
  originalUrl?: string | undefined;
  /**
   * an extra option for `fastify` (and `@fastify/express`) to get ID of request
   */
  id?: string | undefined;
};
export type ExpectedServerResponse = {
  /**
   * set status code
   */
  setStatusCode?: ((status: number) => void) | undefined;
  /**
   * get status code
   */
  getStatusCode?: (() => number) | undefined;
  /**
   * get header
   */
  getHeader: (name: string) => string | string[] | undefined | number;
  /**
   * set header
   */
  setHeader?:
    | ((
        name: string,
        value: number | string | Readonly<string[]>,
      ) => ExpectedServerResponse)
    | undefined;
  /**
   * remove header
   */
  removeHeader?: ((name: string) => void) | undefined;
  /**
   * send
   */
  send?: ((data: string | Buffer) => void) | undefined;
  /**
   * finish
   */
  finish?: ((data?: string | Buffer) => void) | undefined;
  /**
   * get response header
   */
  getResponseHeaders?: (() => string[]) | undefined;
  /**
   * get headers sent
   */
  getHeadersSent?: (() => boolean) | undefined;
  /**
   * stream
   */
  stream?: ((data: ReadStream) => void) | undefined;
  /**
   * get outgoing
   */
  getOutgoing?: (() => ServerResponse | undefined) | undefined;
  /**
   * set state
   */
  setState?: ((name: string, value: unknown) => void) | undefined;
};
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
declare function getRequestHeader<
  Request extends IncomingMessage & ExpectedIncomingMessage,
>(req: Request, name: string): string | string[] | undefined;
/**
 * @template {IncomingMessage & ExpectedIncomingMessage} Request
 * @param {Request} req req
 * @returns {string | undefined} request method
 */
declare function getRequestMethod<
  Request extends IncomingMessage & ExpectedIncomingMessage,
>(req: Request): string | undefined;
/**
 * @template {IncomingMessage & ExpectedIncomingMessage} Request
 * @param {Request} req req
 * @returns {string | undefined} request URL
 */
declare function getRequestURL<
  Request extends IncomingMessage & ExpectedIncomingMessage,
>(req: Request): string | undefined;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {number} code code
 * @returns {void}
 */
declare function setStatusCode<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response, code: number): void;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {number} status code
 */
declare function getStatusCode<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response): number;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @returns {string | string[] | undefined | number} header
 */
declare function getResponseHeader<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response, name: string): string | string[] | undefined | number;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @param {number | string | Readonly<string[]>} value value
 * @returns {Response} response
 */
declare function setResponseHeader<
  Response extends ServerResponse & ExpectedServerResponse,
>(
  res: Response,
  name: string,
  value: number | string | Readonly<string[]>,
): Response;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @returns {void}
 */
declare function removeResponseHeader<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response, name: string): void;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {string[]} header names
 */
declare function getResponseHeaders<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response): string[];
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {boolean} true when headers were sent, otherwise false
 */
declare function getHeadersSent<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response): boolean;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {import("fs").ReadStream} bufferOrStream buffer or stream
 */
declare function pipe<Response extends ServerResponse & ExpectedServerResponse>(
  res: Response,
  bufferOrStream: import("fs").ReadStream,
): void;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string | Buffer} bufferOrString buffer or string
 * @returns {void}
 */
declare function send<Response extends ServerResponse & ExpectedServerResponse>(
  res: Response,
  bufferOrString: string | Buffer,
): void;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {(string | Buffer)=} data data
 */
declare function finish<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response, data?: (string | Buffer) | undefined): void;
/**
 * @param {string} filename filename
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {number} start start
 * @param {number} end end, inclusive
 * @param {number=} length how many bytes that is, which `start` and `end` cannot say for an empty file: both are `0` for it, as for a one-byte file or the range `0-0`
 * @returns {{ bufferOrStream: (Buffer | import("fs").ReadStream), byteLength: number }} result with buffer or stream and byte length
 */
declare function createReadStreamOrReadFile(
  filename: string,
  outputFileSystem: OutputFileSystem,
  start: number,
  end: number,
  length?: number | undefined,
): {
  bufferOrStream: Buffer | import("fs").ReadStream;
  byteLength: number;
};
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
declare function createMultipartByteranges(
  filename: string,
  outputFileSystem: OutputFileSystem,
  ranges: Range[],
  size: number,
  contentType: string | undefined,
): {
  bufferOrStream: Buffer | import("stream").Readable;
  byteLength: number;
  boundary: string;
};
/**
 * @param {import("fs").ReadStream} stream stream
 * @param {boolean} suppress do need suppress?
 * @returns {void}
 */
declare function destroyStream(
  stream: import("fs").ReadStream,
  suppress: boolean,
): void;
/**
 * Has this request's or response's connection closed, so nothing written to
 * it can arrive? Under HTTP/2 that is said only by the stream the two share.
 * @param {{ destroyed?: boolean, stream?: unknown }} message the request or the response
 * @returns {boolean} true when it has closed
 */
declare function isConnectionClosed(message: {
  destroyed?: boolean;
  stream?: unknown;
}): boolean;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @returns {Response} res res
 */
declare function getOutgoing<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response): Response;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 */
declare function initState<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response): void;
/**
 * @template {ServerResponse & ExpectedServerResponse} Response
 * @param {Response} res res
 * @param {string} name name
 * @param {unknown} value state
 * @returns {void}
 */
declare function setState<
  Response extends ServerResponse & ExpectedServerResponse,
>(res: Response, name: string, value: unknown): void;
/**
 * @param {import("fs").ReadStream} stream node readable stream
 * @returns {ReadableStream<Uint8Array>} web readable stream
 */
declare function nodeReadableToWebStream(
  stream: import("fs").ReadStream,
): ReadableStream<Uint8Array>;
import type {
  CorsOption,
  CorsOrigin,
  HotOptions,
  HotClientOptions,
} from "./hot.js";
/** @import { CorsOption, CorsOrigin, HotOptions, HotClientOptions } from "./hot.js" */
declare const CORS_LOCAL_ORIGINS: RegExp;
declare const HOT_DEFAULT_TOKEN = false;
export type CorsGrant = false | "*" | ((origin: string) => boolean);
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
declare function matchOrigin(origin: string, allowed: CorsOrigin): boolean;
/**
 * Read the `cors` option once, so each request costs a call rather than a walk
 * back through every form the option can take.
 * @param {CorsOption} cors the option, as it was given, or the transport's default when it was not
 * @returns {CorsGrant} the resolved answer
 */
declare function resolveCors(cors: CorsOption): CorsGrant;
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
declare function isSameOrigin(req: IncomingMessage, origin: string): boolean;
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
declare function applyCors(
  grant: CorsGrant,
  req: IncomingMessage,
  headers: Record<string, string>,
): void;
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
declare function isUpgradeAllowed(
  grant: CorsGrant,
  req: IncomingMessage,
): boolean;
/**
 * The token the endpoint will require, if any.
 * @param {boolean | string | undefined} option the `hot.token` option
 * @returns {string | false} the token, or false when the endpoint requires none
 */
declare function resolveToken(
  option: boolean | string | undefined,
): string | false;
/**
 * Does a url's pathname match an expected path exactly?
 *
 * Pathname only: the hot endpoint is reached with a query on it — the client's
 * options, and the token — and with a fragment from a page that has one.
 * @param {string | undefined} url url
 * @param {string} expected expected pathname
 * @returns {boolean} true when the url pathname matches the expected path
 */
declare function pathMatch(url: string | undefined, expected: string): boolean;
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
declare function isTokenValid(
  expected: string | false,
  req: IncomingMessage,
): boolean;
export type MimeDbEntry = {
  source?: string;
  charset?: string;
  compressible?: boolean;
  extensions?: readonly string[];
};
/**
 * How official a media type is. The higher the score the more it is preferred
 * where two types claim the same extension.
 * @param {string} mimeType the media type
 * @param {string=} source where `mime-db` got it from
 * @returns {number} the score
 */
declare function mimeScore(
  mimeType: string,
  source?: string | undefined,
): number;
export type MimeTypes = {
  /**
   * the media type an extension, a `.extension`, or a path resolves to
   */
  lookup: (file: string) => string | false;
  /**
   * the charset a media type is served as
   */
  charset: (type: string) => string | false;
  /**
   * a `Content-Type` value for a media type or an extension
   */
  contentType: (str: string) => string | false;
};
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
declare function createMimeTypes(
  extra?: Record<string, string> | undefined,
): MimeTypes;
import type { Compiler, Module, ModuleGraph } from "webpack";
export type EntryData = NonNullable<
  ReturnType<import("webpack").Compilation["entries"]["get"]>
>;
export type DependencyConstructor = Parameters<
  import("webpack").Compilation["dependencyFactories"]["get"]
>[0];
export type WorkerAndWorkletPlugin = {
  /**
   * hooks of the compilation
   */
  getCompilationHooks: (compilation: import("webpack").Compilation) => {
    additionalEntries: {
      tap: (name: string, fn: (requests: string[]) => string[]) => void;
    };
  };
};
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
declare function isWebTarget(compiler: Compiler): boolean;
/**
 * Whether a module builds JavaScript. A shared or remote module names its own
 * source types, yet builds JavaScript; one whose types follow the modules that
 * import it, as a stylesheet's do, may hold stale ones when a rebuild keeps it.
 * @param {Module} module module
 * @param {ModuleGraph} moduleGraph the compilation's module graph
 * @returns {boolean} true unless it surely builds none
 */
declare function buildsJavaScript(
  module: Module,
  moduleGraph: ModuleGraph,
): boolean;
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
declare function filterSource(
  option: string,
  filter: {
    toString: () => string;
  },
): string;
/**
 * The browser options, as the client reads them from its resource query.
 * @param {HotClientOptions | undefined} client the `hot.client` option
 * @param {string=} resolvedPath the path the endpoint is served at
 * @returns {Record<string, string>} query parameters
 */
declare function clientQuery(
  client: HotClientOptions | undefined,
  resolvedPath?: string | undefined,
): Record<string, string>;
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
declare function injectHotClient(
  compilers: Compiler[],
  options: {
    path: string;
    transport: NonNullable<HotOptions["transport"]>;
    inject?: HotOptions["inject"];
    entries?: HotOptions["entries"];
    client?: HotClientOptions;
    token?: string | false;
    tokenRequired?: boolean;
  },
  logger: Logger,
): void;
