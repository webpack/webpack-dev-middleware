export = wrapper;
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {import("./index.js").FilledContext<Request, Response>} context context
 * @returns {import("./index.js").Middleware<Request, Response>} wrapper
 */
declare function wrapper<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(
  context: import("./index.js").FilledContext<Request, Response>,
): import("./index.js").Middleware<Request, Response>;
declare namespace wrapper {
  export {
    getFilenameFromUrl,
    ready,
    FilenameWithExtra,
    SendErrorOptions,
    ReadStream,
    Compiler,
    Stats,
    MultiStats,
    Asset,
    NextFunction,
    IncomingMessage,
    ServerResponse,
    NormalizedHeaders,
    OutputFileSystem,
    Range,
    FSStats,
    Extra,
    CompilationPaths,
    TemplatePath,
  };
}
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {import("./index.js").FilledContext<Request, Response>} context context
 * @param {string} url url
 * @returns {Promise<FilenameWithExtra | undefined>} result of get filename from url
 */
declare function getFilenameFromUrl<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(
  context: import("./index.js").FilledContext<Request, Response>,
  url: string,
): Promise<FilenameWithExtra | undefined>;
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @typedef {object} SendErrorOptions send error options
 * @property {Record<string, number | string | string[] | undefined>=} headers headers
 * @property {import("./index").ModifyResponseData<Request, Response>=} modifyResponseData modify response data callback
 */
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {import("./index.js").FilledContext<Request, Response>} context context
 * @param {import("./index.js").Callback} callback callback
 * @param {Request=} req req
 * @returns {void}
 */
declare function ready<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(
  context: import("./index.js").FilledContext<Request, Response>,
  callback: import("./index.js").Callback,
  req?: Request | undefined,
): void;
type FilenameWithExtra = {
  filename: string;
  extra: Extra;
};
/**
 * send error options
 */
type SendErrorOptions<
  Request extends IncomingMessage,
  Response extends ServerResponse,
> = {
  /**
   * headers
   */
  headers?: Record<string, number | string | string[] | undefined> | undefined;
  /**
   * modify response data callback
   */
  modifyResponseData?:
    import("./index").ModifyResponseData<Request, Response> | undefined;
};
type ReadStream = import("fs").ReadStream;
type Compiler = import("webpack").Compiler;
type Stats = import("webpack").Stats;
type MultiStats = import("webpack").MultiStats;
type Asset = import("webpack").Asset;
type NextFunction = import("./index.js").NextFunction;
type IncomingMessage = import("./index.js").IncomingMessage;
type ServerResponse = import("./index.js").ServerResponse;
type NormalizedHeaders = import("./index.js").NormalizedHeaders;
type OutputFileSystem = import("./index.js").OutputFileSystem;
type Range = import("./utils.js").Range;
type FSStats = import("fs").Stats;
type Extra = {
  /**
   * stats
   */
  stats: FSStats;
  /**
   * true when immutable, otherwise false
   */
  immutable?: boolean | undefined;
  /**
   * outputFileSystem
   */
  outputFileSystem: OutputFileSystem;
};
/**
 * Where a compilation's assets are asked for and where they are read from.
 * Both are templated, so each takes a pass through webpack's `assetPath` hook
 * — the same answer for every request to one compilation, so it is worked out
 * once. Keyed weakly: the entry goes with the compilation.
 */
type CompilationPaths = {
  publicPathname: string;
  outputPath: string;
} | null;
type TemplatePath = Parameters<import("webpack").Compilation["getPath"]>[0];
