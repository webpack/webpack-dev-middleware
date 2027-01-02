export { getFilenameFromUrl };
export { ready };
export { wrapper };
import type { Stats as FSStats } from "fs";
export type Schema = import("schema-utils/declarations/validate").Schema;
export type Compiler = import("webpack").Compiler;
export type MultiCompiler = import("webpack").MultiCompiler;
export type Compilation = import("webpack").Compilation;
export type Configuration = import("webpack").Configuration;
export type Stats = import("webpack").Stats;
export type MultiStats = import("webpack").MultiStats;
export type ReadStream = import("fs").ReadStream;
export type Readable = import("stream").Readable;
export type HotOptions = import("./hot").HotOptions;
export type HotInstance = import("./hot").HotInstance;
export type MimeTypes = import("./utils").MimeTypes;
export type ExtendedServerResponse = {
  /**
   * locals
   */
  locals?:
    | {
        webpack?: {
          devMiddleware?: Context<IncomingMessage, ServerResponse>;
        };
      }
    | undefined;
};
export type IncomingMessage = import("http").IncomingMessage;
export type ServerResponse = import("http").ServerResponse &
  ExtendedServerResponse;
export type NextFunction = (err?: unknown | undefined) => void;
export type WatchOptions = NonNullable<Configuration["watchOptions"]>;
export type Watching = Compiler["watching"];
export type MultiWatching = ReturnType<MultiCompiler["watch"]>;
export type OutputFileSystem = import("webpack").OutputFileSystem & {
  createReadStream?: typeof import("fs").createReadStream;
  statSync: typeof import("fs").statSync;
  readFileSync: typeof import("fs").readFileSync;
};
export type Logger = ReturnType<Compiler["getInfrastructureLogger"]>;
export type Callback = (stats?: (Stats | MultiStats) | undefined) => void;
export type ResponseData = {
  /**
   * data
   */
  data: Buffer | Readable;
  /**
   * byte length
   */
  byteLength: number;
};
export type ModifyResponseData<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = (
  req: RequestInternal,
  res: ResponseInternal,
  data: Buffer | Readable,
  byteLength: number,
) => ResponseData;
export type Context<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = {
  /**
   * state
   */
  state: boolean;
  /**
   * stats
   */
  stats: Stats | MultiStats | undefined;
  /**
   * callbacks
   */
  callbacks: Callback[];
  /**
   * options, with `cache` and `mime` filled in
   */
  options: NormalizedOptions<RequestInternal, ResponseInternal>;
  /**
   * compiler
   */
  compiler: Compiler | MultiCompiler;
  /**
   * watching
   */
  watching: Watching | MultiWatching;
  /**
   * logger
   */
  logger: Logger;
  /**
   * output file system
   */
  outputFileSystem: OutputFileSystem;
  /**
   * hot module replacement instance
   */
  hot?: HotInstance | undefined;
  /**
   * extension to media type, for this instance
   */
  mimeTypes: MimeTypes;
};
export type FilledContext<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = WithoutUndefined<Context<RequestInternal, ResponseInternal>, "watching">;
export type NormalizedHeaders =
  | Record<string, string | number>
  | {
      key: string;
      value: number | string;
    }[];
export type Headers<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> =
  | NormalizedHeaders
  | ((
      req: RequestInternal,
      res: ResponseInternal,
      context: Context<RequestInternal, ResponseInternal>,
    ) => void | undefined | NormalizedHeaders)
  | undefined;
export type CacheOptions = {
  /**
   * generate an `ETag` header, weak or strong
   */
  etag?: ("weak" | "strong") | undefined;
  /**
   * generate a `Last-Modified` header from the file system's value
   */
  lastModified?: boolean | undefined;
  /**
   * set a `Cache-Control` header
   */
  control?:
    | (
        | boolean
        | number
        | string
        | {
            maxAge?: number;
            immutable?: boolean;
          }
      )
    | undefined;
  /**
   * send `Cache-Control: public, max-age=31536000, immutable` for an asset with a hash in its name
   */
  immutable?: boolean | undefined;
};
export type NormalizedOptions<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = Options<RequestInternal, ResponseInternal> & {
  cache: CacheOptions;
  mime: MimeOptions;
};
export type MimeOptions = {
  /**
   * register custom media types or extension mappings
   */
  types?:
    | {
        [key: string]: string;
      }
    | undefined;
  /**
   * the media type to fall back on when the content type cannot be determined
   */
  default?: string | undefined;
};
export type Options<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = {
  /**
   * how responses are cached
   */
  cache?: CacheOptions | undefined;
  /**
   * how a file's media type is decided
   */
  mime?: MimeOptions | undefined;
  /**
   * deprecated, use `mime.types`
   */
  mimeTypes?:
    | {
        [key: string]: string;
      }
    | undefined;
  /**
   * deprecated, use `mime.default`
   */
  mimeTypeDefault?: (string | undefined) | undefined;
  /**
   * write to disk
   */
  writeToDisk?: (boolean | ((targetPath: string) => boolean)) | undefined;
  /**
   * methods
   */
  methods?: string[] | undefined;
  /**
   * headers
   */
  headers?: Headers<RequestInternal, ResponseInternal> | undefined;
  /**
   * public path
   */
  publicPath?: NonNullable<Configuration["output"]>["publicPath"] | undefined;
  /**
   * stats
   */
  stats?: Configuration["stats"] | undefined;
  /**
   * is server side render
   */
  serverSideRender?: boolean | undefined;
  /**
   * output file system
   */
  outputFileSystem?: OutputFileSystem | undefined;
  /**
   * index
   */
  index?: (boolean | string) | undefined;
  /**
   * modify response data
   */
  modifyResponseData?:
    ModifyResponseData<RequestInternal, ResponseInternal> | undefined;
  /**
   * deprecated, use `cache.etag`
   */
  etag?: ("weak" | "strong") | undefined;
  /**
   * deprecated, use `cache.lastModified`
   */
  lastModified?: boolean | undefined;
  /**
   * deprecated, use `cache.control`
   */
  cacheControl?:
    | (
        | boolean
        | number
        | string
        | {
            maxAge?: number;
            immutable?: boolean;
          }
      )
    | undefined;
  /**
   * deprecated, use `cache.immutable`
   */
  cacheImmutable?: boolean | undefined;
  /**
   * forward error to next middleware
   */
  forwardError?: boolean | undefined;
  /**
   * enable hot module replacement
   */
  hot?: (boolean | HotOptions) | undefined;
};
export type Middleware<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = (
  req: RequestInternal,
  res: ResponseInternal,
  next: NextFunction,
) => Promise<void>;
export type GetFilenameFromUrl = (
  url: string,
) => Promise<FilenameWithExtra | undefined>;
export type WaitUntilValid = (callback: Callback) => void;
export type Invalidate = (callback: Callback) => void;
export type Attach = (server: import("node:http").Server) => void;
export type HandleUpgrade = (
  req: IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
) => boolean;
export type Publish = (
  payload: import("./hot").Payload | import("./hot").CustomPayload,
  client?: unknown | undefined,
) => void;
export type PublishTo = (
  client: unknown,
  payload: import("./hot").Payload | import("./hot").CustomPayload,
) => void;
export type OnConnect = HotInstance["onConnect"];
export type Close = (callback: (err: Error | null | undefined) => void) => void;
export type AdditionalMethods<
  RequestInternal extends IncomingMessage,
  ResponseInternal extends ServerResponse,
> = {
  /**
   * get filename from url
   */
  getFilenameFromUrl: GetFilenameFromUrl;
  /**
   * wait until valid
   */
  waitUntilValid: WaitUntilValid;
  /**
   * invalidate
   */
  invalidate: Invalidate;
  /**
   * answer WebSocket upgrades on this server
   */
  attach: Attach;
  /**
   * answer one WebSocket upgrade, for a server that owns its own `upgrade` event
   */
  handleUpgrade: HandleUpgrade;
  /**
   * called with each client that joins, and the request it joined with
   */
  onConnect: OnConnect;
  /**
   * put a payload of your own on the hot stream, for every client or, given one, for that client alone — a no-op when `hot` is off
   */
  publish: Publish;
  /**
   * deprecated, use `publish(payload, client)` — put a payload on the hot stream for one client
   */
  publishTo: PublishTo;
  /**
   * the secret the hot endpoint's client is given, for a client of your own to put on the url; false when there is none, undefined when `hot` is off
   */
  token?: (string | false | undefined) | undefined;
  /**
   * close
   */
  close: Close;
  /**
   * context
   */
  context: Context<RequestInternal, ResponseInternal>;
};
export type API<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = Middleware<RequestInternal, ResponseInternal> &
  AdditionalMethods<RequestInternal, ResponseInternal>;
export type WithOptional<T, K extends keyof T> = Omit<T, K> & Partial<T>;
export type WithoutUndefined<T, K extends keyof T> = T & {
  [P in K]: NonNullable<T[P]>;
};
export type StatsOptions = Configuration["stats"];
export type MultiStatsOptions = {
  children: Configuration["stats"][];
};
export type StatsObjectOptions = Exclude<
  Configuration["stats"],
  boolean | string | undefined
>;
export type WrappedMiddleware<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = ((ctx: unknown, next: () => unknown) => Promise<Response | void>) & {
  devMiddleware: API<RequestInternal, ResponseInternal>;
};
export type HonoContext<
  RequestInternal extends IncomingMessage = IncomingMessage,
  ResponseInternal extends ServerResponse = ServerResponse,
> = {
  /**
   * bindings of the server, the Node.js response among them
   */
  env?:
    | {
        outgoing?: ServerResponse;
      }
    | undefined;
  /**
   * respond with a body
   */
  body: (data: unknown, status: number) => Response;
  /**
   * respond with JSON
   */
  json: (data: unknown) => Response;
  /**
   * set the status
   */
  status: (status: number) => void;
  /**
   * set a variable
   */
  set: (name: string, value: unknown) => void;
  /**
   * request
   */
  req: RequestInternal &
    import("./utils").ExpectedIncomingMessage & {
      header: {
        (): Record<string, string>;
        (name: string): string | undefined;
      };
    };
  /**
   * response
   */
  res: ResponseInternal &
    import("./utils").ExpectedServerResponse & {
      headers: globalThis.Headers;
      status: number;
    };
};
export type HapiPluginBase<S, O> = {
  /**
   * register
   */
  register: (server: S, options: O) => void | Promise<void>;
};
export type HapiPlugin<S, O> = HapiPluginBase<S, O> & {
  pkg: {
    name: string;
  };
  multiple: boolean;
};
export type HapiOptions = Options & {
  compiler: Compiler | MultiCompiler;
};
export type FileVersion = {
  size: number | bigint;
  mtime: Date;
  mtimeMs?: number | bigint;
  ino?: number | bigint;
};
export type Extra = {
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
export type FilenameWithExtra = {
  filename: string;
  extra: Extra;
};
export type CompilationPaths = {
  publicPathname: string;
  outputPath: string;
} | null;
export type TemplatePath = Parameters<
  import("webpack").Compilation["getPath"]
>[0];
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {FilledContext<Request, Response>} context context
 * @param {string} url url
 * @returns {Promise<FilenameWithExtra | undefined>} result of get filename from url
 */
declare function getFilenameFromUrl<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(
  context: FilledContext<Request, Response>,
  url: string,
): Promise<FilenameWithExtra | undefined>;
export type SendErrorOptions<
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
  modifyResponseData?: ModifyResponseData<Request, Response> | undefined;
};
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @typedef {object} SendErrorOptions send error options
 * @property {Record<string, number | string | string[] | undefined>=} headers headers
 * @property {ModifyResponseData<Request, Response>=} modifyResponseData modify response data callback
 */
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {FilledContext<Request, Response>} context context
 * @param {Callback} callback callback
 * @param {Request=} req req
 * @returns {void}
 */
declare function ready<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(
  context: FilledContext<Request, Response>,
  callback: Callback,
  req?: Request | undefined,
): void;
/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {FilledContext<Request, Response>} context context
 * @returns {Middleware<Request, Response>} wrapper
 */
declare function wrapper<
  Request extends IncomingMessage,
  Response extends ServerResponse,
>(context: FilledContext<Request, Response>): Middleware<Request, Response>;
