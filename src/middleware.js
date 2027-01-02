const path = require("node:path");
const querystring = require("node:querystring");
const { Transform, finished, pipeline } = require("node:stream");

const {
  createMultipartByteranges,
  createReadStreamOrReadFile,
  destroyStream,
  escapeHtml,
  etag,
  finish,
  getHeadersSent,
  getOutgoing,
  getRequestHeader,
  getRequestMethod,
  getRequestURL,
  getResponseHeader,
  getResponseHeaders,
  getStatusCode,
  getValueContentRangeHeader,
  initState,
  isConnectionClosed,
  memorize,
  parseHttpDate,
  parseRange,
  parseTokenList,
  pathMatch: hotPathMatch,
  pipe,
  removeResponseHeader,
  send,
  setResponseHeader,
  setState,
  setStatusCode,
} = require("./utils");

/** @import { Stats as FSStats } from "fs" */
/** @import { Range } from "./utils.js" */

// Published as part of `types/`, which an `@import` would leave out.
/* eslint-disable webpack/prefer-import-tag */
/** @typedef {import("schema-utils/declarations/validate").Schema} Schema */
/** @typedef {import("webpack").Compiler} Compiler */
/** @typedef {import("webpack").MultiCompiler} MultiCompiler */
/** @typedef {import("webpack").Compilation} Compilation */
/** @typedef {import("webpack").Configuration} Configuration */
/** @typedef {import("webpack").Stats} Stats */
/** @typedef {import("webpack").MultiStats} MultiStats */
/** @typedef {import("fs").ReadStream} ReadStream */
/** @typedef {import("stream").Readable} Readable */
/** @typedef {import("./hot").HotOptions} HotOptions */
/** @typedef {import("./hot").HotInstance} HotInstance */
/** @typedef {import("./utils").MimeTypes} MimeTypes */
/* eslint-enable webpack/prefer-import-tag */

/**
 * @typedef {object} ExtendedServerResponse
 * @property {{ webpack?: { devMiddleware?: Context<IncomingMessage, ServerResponse> } }=} locals locals
 */

// Published as part of `types/`, which an `@import` would leave out.
// eslint-disable-next-line webpack/prefer-import-tag
/** @typedef {import("http").IncomingMessage} IncomingMessage */
/** @typedef {import("http").ServerResponse & ExtendedServerResponse} ServerResponse */

/**
 * @callback NextFunction
 * @param {unknown=} err error
 * @returns {void}
 */

/** @typedef {NonNullable<Configuration["watchOptions"]>} WatchOptions */
/** @typedef {Compiler["watching"]} Watching */
/** @typedef {ReturnType<MultiCompiler["watch"]>} MultiWatching */
/** @typedef {import("webpack").OutputFileSystem & { createReadStream?: typeof import("fs").createReadStream, statSync: typeof import("fs").statSync, readFileSync: typeof import("fs").readFileSync }} OutputFileSystem */
/** @typedef {ReturnType<Compiler["getInfrastructureLogger"]>} Logger */

/**
 * @callback Callback
 * @param {(Stats | MultiStats)=} stats
 * @returns {void}
 */

/**
 * @typedef {object} ResponseData
 * @property {Buffer | Readable} data data
 * @property {number} byteLength byte length
 */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @callback ModifyResponseData
 * @param {RequestInternal} req req
 * @param {ResponseInternal} res res
 * @param {Buffer | Readable} data the body: a `Buffer`, a `ReadStream` of the file or of one range of it, or for more than one range a `Readable` of the `multipart/byteranges` body
 * @param {number} byteLength byte length
 * @returns {ResponseData}
 */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {object} Context
 * @property {boolean} state state
 * @property {Stats | MultiStats | undefined} stats stats
 * @property {Callback[]} callbacks callbacks
 * @property {NormalizedOptions<RequestInternal, ResponseInternal>} options options, with `cache` and `mime` filled in
 * @property {Compiler | MultiCompiler} compiler compiler
 * @property {Watching | MultiWatching} watching watching
 * @property {Logger} logger logger
 * @property {OutputFileSystem} outputFileSystem output file system
 * @property {HotInstance=} hot hot module replacement instance
 * @property {MimeTypes} mimeTypes extension to media type, for this instance
 */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {WithoutUndefined<Context<RequestInternal, ResponseInternal>, "watching">} FilledContext
 */

/** @typedef {Record<string, string | number> | { key: string, value: number | string }[]} NormalizedHeaders */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {NormalizedHeaders | ((req: RequestInternal, res: ResponseInternal, context: Context<RequestInternal, ResponseInternal>) => void | undefined | NormalizedHeaders) | undefined} Headers
 */

/**
 * @typedef {object} CacheOptions
 * @property {("weak" | "strong")=} etag generate an `ETag` header, weak or strong
 * @property {boolean=} lastModified generate a `Last-Modified` header from the file system's value
 * @property {(boolean | number | string | { maxAge?: number, immutable?: boolean })=} control set a `Cache-Control` header
 * @property {boolean=} immutable send `Cache-Control: public, max-age=31536000, immutable` for an asset with a hash in its name
 */

/**
 * The options as everything below the entry point sees them: the legacy flat
 * spellings have been folded in, so `cache` and `mime` are always objects.
 * @template {IncomingMessage} [RequestInternal = IncomingMessage]
 * @template {ServerResponse} [ResponseInternal = ServerResponse]
 * @typedef {Options<RequestInternal, ResponseInternal> & { cache: CacheOptions, mime: MimeOptions }} NormalizedOptions
 */

/**
 * @typedef {object} MimeOptions
 * @property {{ [key: string]: string }=} types register custom media types or extension mappings
 * @property {string=} default the media type to fall back on when the content type cannot be determined
 */

/**
 * @template {IncomingMessage} [RequestInternal = IncomingMessage]
 * @template {ServerResponse} [ResponseInternal = ServerResponse]
 * @typedef {object} Options
 * @property {CacheOptions=} cache how responses are cached
 * @property {MimeOptions=} mime how a file's media type is decided
 * @property {{ [key: string]: string }=} mimeTypes deprecated, use `mime.types`
 * @property {(string | undefined)=} mimeTypeDefault deprecated, use `mime.default`
 * @property {(boolean | ((targetPath: string) => boolean))=} writeToDisk write to disk
 * @property {string[]=} methods methods
 * @property {Headers<RequestInternal, ResponseInternal>=} headers headers
 * @property {NonNullable<Configuration["output"]>["publicPath"]=} publicPath public path
 * @property {Configuration["stats"]=} stats stats
 * @property {boolean=} serverSideRender is server side render
 * @property {OutputFileSystem=} outputFileSystem output file system
 * @property {(boolean | string)=} index index
 * @property {ModifyResponseData<RequestInternal, ResponseInternal>=} modifyResponseData modify response data
 * @property {("weak" | "strong")=} etag deprecated, use `cache.etag`
 * @property {boolean=} lastModified deprecated, use `cache.lastModified`
 * @property {(boolean | number | string | { maxAge?: number, immutable?: boolean })=} cacheControl deprecated, use `cache.control`
 * @property {boolean=} cacheImmutable deprecated, use `cache.immutable`
 * @property {boolean=} forwardError forward error to next middleware
 * @property {(boolean | HotOptions)=} hot enable hot module replacement
 */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @callback Middleware
 * @param {RequestInternal} req request
 * @param {ResponseInternal} res response
 * @param {NextFunction} next next function
 * @returns {Promise<void>}
 */

/**
 * @callback GetFilenameFromUrl
 * @param {string} url request URL
 * @returns {Promise<FilenameWithExtra | undefined>} a filename with additional information, or `undefined` if nothing is found
 */

/**
 * @callback WaitUntilValid
 * @param {Callback} callback
 * @returns {void}
 */

/**
 * @callback Invalidate
 * @param {Callback} callback
 * @returns {void}
 */

/**
 * @callback Attach
 * @param {import("node:http").Server} server HTTP server the `hot.transport: "ws"` endpoint answers upgrades on
 * @returns {void}
 */

/**
 * @callback HandleUpgrade
 * @param {IncomingMessage} req the request being upgraded
 * @param {import("node:stream").Duplex} socket the request's socket
 * @param {Buffer} head the first packet of the upgraded stream
 * @returns {boolean} true when the endpoint answered the upgrade, false when the request was not its own — or `hot` is off, or the transport answers no upgrades
 */

/**
 * @callback Publish
 * @param {import("./hot").Payload | import("./hot").CustomPayload} payload the payload to publish
 * @param {unknown=} client a client `onConnect` handed over, to publish to it alone; every client when left out
 * @returns {void}
 */

/**
 * @deprecated Use `publish(payload, client)` instead.
 * @callback PublishTo
 * @param {unknown} client a client `onConnect` handed over
 * @param {import("./hot").Payload | import("./hot").CustomPayload} payload the payload to publish to it
 * @returns {void}
 */

/** @typedef {HotInstance["onConnect"]} OnConnect called with each client once it has joined, and the request it joined with, before anything is published to it */

/**
 * @callback Close
 * @param {(err: Error | null | undefined) => void} callback
 * @returns {void}
 */

/**
 * @template {IncomingMessage} RequestInternal
 * @template {ServerResponse} ResponseInternal
 * @typedef {object} AdditionalMethods
 * @property {GetFilenameFromUrl} getFilenameFromUrl get filename from url
 * @property {WaitUntilValid} waitUntilValid wait until valid
 * @property {Invalidate} invalidate invalidate
 * @property {Attach} attach answer WebSocket upgrades on this server
 * @property {HandleUpgrade} handleUpgrade answer one WebSocket upgrade, for a server that owns its own `upgrade` event
 * @property {OnConnect} onConnect called with each client that joins, and the request it joined with
 * @property {Publish} publish put a payload of your own on the hot stream, for every client or, given one, for that client alone — a no-op when `hot` is off
 * @property {PublishTo} publishTo deprecated, use `publish(payload, client)` — put a payload on the hot stream for one client
 * @property {(string | false | undefined)=} token the secret the hot endpoint's client is given, for a client of your own to put on the url; false when there is none, undefined when `hot` is off
 * @property {Close} close close
 * @property {Context<RequestInternal, ResponseInternal>} context context
 */

/**
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {Middleware<RequestInternal, ResponseInternal> & AdditionalMethods<RequestInternal, ResponseInternal>} API
 */

/**
 * @template T
 * @template {keyof T} K
 * @typedef {Omit<T, K> & Partial<T>} WithOptional
 */

/**
 * @template T
 * @template {keyof T} K
 * @typedef {T & { [P in K]: NonNullable<T[P]> }} WithoutUndefined
 */

/** @typedef {Configuration["stats"]} StatsOptions */
/** @typedef {{ children: Configuration["stats"][] }} MultiStatsOptions */
/** @typedef {Exclude<Configuration["stats"], boolean | string | undefined>} StatsObjectOptions */

/**
 * What `koaWrapper` and `honoWrapper` return. The context is the framework's own, which neither
 * declares.
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {((ctx: unknown, next: () => unknown) => Promise<Response | void>) & { devMiddleware: API<RequestInternal, ResponseInternal> }} WrappedMiddleware
 */

/**
 * What is used of a Hono context.
 * @template {IncomingMessage} [RequestInternal=IncomingMessage]
 * @template {ServerResponse} [ResponseInternal=ServerResponse]
 * @typedef {object} HonoContext
 * @property {{ outgoing?: ServerResponse }=} env bindings of the server, the Node.js response among them
 * @property {(data: unknown, status: number) => Response} body respond with a body
 * @property {(data: unknown) => Response} json respond with JSON
 * @property {(status: number) => void} status set the status
 * @property {(name: string, value: unknown) => void} set set a variable
 * @property {RequestInternal & import("./utils").ExpectedIncomingMessage & { header: { (): Record<string, string>, (name: string): string | undefined } }} req request
 * @property {ResponseInternal & import("./utils").ExpectedServerResponse & { headers: globalThis.Headers, status: number }} res response
 */

/**
 * @template S
 * @template O
 * @typedef {object} HapiPluginBase
 * @property {(server: S, options: O) => void | Promise<void>} register register
 */

/**
 * @template S
 * @template O
 * @typedef {HapiPluginBase<S, O> & { pkg: { name: string }, multiple: boolean }} HapiPlugin
 */

/**
 * @typedef {Options & { compiler: Compiler | MultiCompiler }} HapiOptions
 */

/**
 * @param {unknown} value a body
 * @returns {boolean} true when it is a stream, which holds what it reads from open
 */
function isStream(value) {
  const stream = /** @type {import("stream").Readable | undefined} */ (value);

  return (
    typeof stream?.pipe === "function" && typeof stream.destroy === "function"
  );
}

/** @typedef {{ size: number | bigint, mtime: Date, mtimeMs?: number | bigint, ino?: number | bigint }} FileVersion */

/**
 * When the file was last written, as precisely as its file system says:
 * `mtimeMs` keeps the fraction of a millisecond that `mtime` drops.
 * @param {FileVersion} stats stats
 * @returns {number | bigint} the modification time
 */
function modifiedAt(stats) {
  return typeof stats.mtimeMs === "undefined"
    ? stats.mtime.getTime()
    : stats.mtimeMs;
}

/**
 * Is the file still the version described by these stats?
 * @param {FileVersion} before the file as it was
 * @param {FileVersion} now the file as it is
 * @returns {boolean} true when nothing says it was written since
 */
function isSameVersion(before, now) {
  return (
    now.size === before.size &&
    modifiedAt(now) === modifiedAt(before) &&
    (typeof now.ino !== "number" ||
      typeof before.ino !== "number" ||
      now.ino === before.ino)
  );
}

/**
 * Cut the response off, where there is one to cut.
 * @param {ServerResponse} res response
 */
function destroyOutgoing(res) {
  const outgoing = getOutgoing(res);

  if (typeof outgoing?.destroy === "function") {
    outgoing.destroy();
  }
}

const BYTES_RANGE_REGEXP = /^ *bytes/i;

/**
 * @param {string} input input
 * @returns {string} unescape input
 */
function decode(input) {
  return querystring.unescape(input);
}

// Only the pathname is ever read, and a `URL` cannot be carried around by
// spreading it — its properties live on the prototype, so `{ ...url }` copies
// nothing. The decoded pathname is returned on its own instead.
const memoizedParsePathname = memorize((url) =>
  // `URL` does not decode the pathname the way we need it.
  decode(new URL(url, "http://localhost").pathname),
);

const UP_PATH_REGEXP = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * @typedef {object} Extra
 * @property {FSStats} stats stats
 * @property {boolean=} immutable true when immutable, otherwise false
 * @property {OutputFileSystem} outputFileSystem outputFileSystem
 */

/**
 * decodeURIComponent.
 *
 * Allows V8 to only deoptimize this fn instead of all of send().
 * @param {string} input
 * @returns {string}
 */

class FilenameError extends Error {
  /**
   * @param {string} message message
   * @param {number=} code error code
   */
  constructor(message, code) {
    super(message);
    this.name = "FilenameError";
    this.statusCode = code;
  }
}

/** @typedef {{ filename: string, extra: Extra }} FilenameWithExtra */

/**
 * @param {unknown} error error
 * @returns {boolean} true when error is like not found, otherwise false
 */
function isNotFoundError(error) {
  switch (/** @type {NodeJS.ErrnoException} */ (error).code) {
    case "ENAMETOOLONG":
    case "ENOENT":
    case "ENOTDIR":
      return true;
    default:
      return false;
  }
}

/**
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {string} filename filename
 * @returns {Promise<FSStats | undefined>} its stats, or undefined when there is no such file
 */
function stat(outputFileSystem, filename) {
  return new Promise((resolve, reject) => {
    outputFileSystem.stat(filename, (error, stats) => {
      if (!error) {
        resolve(/** @type {FSStats} */ (stats));
      } else if (isNotFoundError(error)) {
        resolve(undefined);
      } else {
        reject(error);
      }
    });
  });
}

// Files up to one stream chunk are read whole, in one call: setting up and
// running a stream costs more than the read itself.
const SMALL_FILE_SIZE = 64 * 1024;

/**
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {string} filename the file
 * @returns {Promise<Buffer>} its content
 */
function readFile(outputFileSystem, filename) {
  return new Promise((resolve, reject) => {
    outputFileSystem.readFile(filename, (error, content) => {
      if (error) {
        reject(error);
      } else {
        resolve(/** @type {Buffer} */ (content));
      }
    });
  });
}

/**
 * An error for a body that is not the version its strong `ETag` describes.
 * @param {string} filename the file
 * @returns {Error} the error
 */
function changedError(filename) {
  return new Error(
    `"${filename}" changed while it was being sent, so it no longer matches its strong ETag.`,
  );
}

/**
 * Pass a body through, but hold its last chunk back until the file is known
 * to be the one its strong `ETag` describes — the tag comes from an earlier
 * read, and a rebuild can write the file in between. Changed, the stream
 * fails before its last chunk, so the response is cut off short rather than
 * sent whole under the tag of another version.
 * @param {import("stream").Readable} source the body
 * @param {OutputFileSystem} outputFileSystem output file system
 * @param {string} filename the file
 * @param {FSStats} stats the file as it was before the tag was computed
 * @returns {import("stream").Readable} the body, checked
 */
function sentUnchanged(source, outputFileSystem, filename, stats) {
  /** @type {Buffer | undefined} */
  let held;

  const checked = new Transform({
    transform(chunk, encoding, callback) {
      const previous = held;

      held = chunk;
      callback(null, previous);
    },
    flush(callback) {
      stat(outputFileSystem, filename).then(
        (now) =>
          now && isSameVersion(stats, now)
            ? callback(null, held)
            : callback(changedError(filename)),
        callback,
      );
    },
  });

  // Destroying either end destroys the other, so the file is closed however
  // the body ends.
  pipeline(source, checked, () => {});

  return checked;
}

/**
 * Strong `ETag`s, reused while a version of a file — its path, size,
 * modification time and inode — is unchanged and still cached, rather than
 * computed by reading the whole file for every request. Requests that arrive
 * while one is computed share it, and a failed one is not kept. Bounded, so
 * old versions fall out, and emptied with every build.
 * @returns {(filename: string, extra: Extra, build: unknown) => Promise<string>} the tag of a file, from a cache emptied when `build` changes
 */
function createStrongTags() {
  /** @type {Map<string, { data: Promise<string> }>} */
  const cache = new Map();
  const tagOf = memorize(
    /**
     * @param {string} key the version
     * @param {string} filename the file
     * @param {OutputFileSystem} outputFileSystem output file system
     * @param {FSStats} stats the version the tag is for
     * @returns {Promise<string>} its tag
     */
    (key, filename, outputFileSystem, stats) => {
      const { size } = stats;
      const { bufferOrStream } = createReadStreamOrReadFile(
        filename,
        outputFileSystem,
        0,
        Math.max(size - 1, 0),
        size,
      );

      return etag(bufferOrStream)
        .then(async ({ hash }) => {
          // Kept only if what was read is the version the key names: a file
          // written between the stat and the read would otherwise leave its
          // tag under the old version's key.
          const now = await stat(outputFileSystem, filename);

          if (!now || !isSameVersion(stats, now)) {
            throw changedError(filename);
          }

          return hash;
        })
        .catch((error) => {
          cache.delete(key);

          if (isStream(bufferOrStream)) {
            destroyStream(/** @type {ReadStream} */ (bufferOrStream), true);
          }

          throw error;
        });
    },
    { cache },
  );

  /** @type {unknown} */
  let currentBuild;

  return (filename, { stats, outputFileSystem }, build) => {
    // Every tag is dropped with each build: a file system whose timestamps
    // are too coarse to tell two writes apart cannot keep an old one alive.
    if (build !== currentBuild) {
      currentBuild = build;
      cache.clear();
    }

    return tagOf(
      `${filename}\0${stats.size}\0${modifiedAt(stats)}\0${stats.ino}`,
      filename,
      outputFileSystem,
      stats,
    );
  };
}

/**
 * Where a compilation's assets are asked for and where they are read from.
 * Both are templated, so each takes a pass through webpack's `assetPath` hook
 * — the same answer for every request to one compilation, so it is worked out
 * once. Keyed weakly: the entry goes with the compilation.
 * @typedef {{ publicPathname: string, outputPath: string } | null} CompilationPaths
 */

/** @typedef {Parameters<import("webpack").Compilation["getPath"]>[0]} TemplatePath */

/** @type {WeakMap<import("webpack").Compilation, Map<TemplatePath, CompilationPaths>>} */
const compilationPaths = new WeakMap();

/**
 * @param {import("webpack").Compilation} compilation compilation
 * @param {TemplatePath} publicPath the `publicPath` option, or the compilation's own
 * @returns {CompilationPaths} its paths, or null when its public path is not a url
 */
function getCompilationPaths(compilation, publicPath) {
  let byPublicPath = compilationPaths.get(compilation);

  if (!byPublicPath) {
    byPublicPath = new Map();
    compilationPaths.set(compilation, byPublicPath);
  }

  let paths = byPublicPath.get(publicPath);

  if (paths === undefined) {
    try {
      paths = {
        publicPathname: memoizedParsePathname(
          publicPath === "auto" ? "/" : compilation.getPath(publicPath),
        ),
        // The `output.path` is always present and always absolute
        outputPath: compilation.getPath(compilation.outputOptions.path || ""),
      };
    } catch {
      paths = null;
    }

    byPublicPath.set(publicPath, paths);
  }

  return paths;
}

/**
 * The file a request's pathname names under a compilation's output root, or
 * why it may not be served. Pure, and asked again for every request to the
 * same asset, so remembered — the error too, as a value to throw.
 */
const memoizedResolvePath = memorize(
  /**
   * @param {string} key cache key
   * @param {string} pathname decoded request pathname
   * @param {NonNullable<CompilationPaths>} paths the compilation's paths
   * @returns {string | FilenameError} the file, or the error to answer with
   */
  (key, pathname, paths) => {
    const { publicPathname, outputPath } = paths;

    // Null byte(s)
    if (pathname.includes("\0")) {
      return new FilenameError("Bad Request", 400);
    }

    // ".." is malicious
    if (UP_PATH_REGEXP.test(path.normalize(`./${pathname}`))) {
      return new FilenameError("Forbidden", 403);
    }

    // What is left of the request once the `publicPath` prefix is off, and
    // what gets joined onto the output root.
    // `/complex/foo.js` => `foo.js`
    const relativePathname = pathname.slice(publicPathname.length);

    // A `..` in that remainder walks out of the output root, and the guard
    // above catches almost none of them: it tests the *normalized* whole
    // pathname, where `/public/../secret` has become `secret` with no `..`
    // segment left to match, and `/assets../secret` never had a `..` segment
    // to begin with — it is a sibling that merely shares the prefix, which a
    // `publicPath` with no trailing slash makes possible. So the remainder is
    // checked on its own, before it is joined onto anything.
    if (UP_PATH_REGEXP.test(path.normalize(`./${relativePathname}`))) {
      return new FilenameError("Forbidden", 403);
    }

    // `foo.js` => `/home/user/my-project/dist/foo.js`
    const filename = path.join(outputPath, relativePathname);

    // ... and whatever that resolved to has to be inside the output root.
    // Nothing above is expected to let an escape through any more, which is
    // the point of keeping this: it is the one check that reasons about the
    // final path rather than the shape of the request, so it still holds if
    // some encoding or platform quirk gets past the others.
    const relative = path.relative(outputPath, filename);

    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return new FilenameError("Forbidden", 403);
    }

    return filename;
  },
);

/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {FilledContext<Request, Response>} context context
 * @param {string} url url
 * @returns {Promise<FilenameWithExtra | undefined>} result of get filename from url
 */
async function getFilenameFromUrl(context, url) {
  /** @type {string} */
  let pathname;

  try {
    // The `url` property of the `request` contains only `pathname`, `search`
    // and `hash`.
    pathname = memoizedParsePathname(url);
  } catch {
    return;
  }

  const { options, stats } = context;

  // None after a build that failed outright, so nothing to serve.
  if (!stats) {
    return;
  }

  /** @type {Stats[]} */
  const allStats =
    /** @type {MultiStats} */
    (stats).stats || [/** @type {Stats} */ (stats)];

  const index =
    options.index === false
      ? undefined
      : typeof options.index === "string"
        ? options.index
        : "index.html";

  for (const { compilation } of allStats) {
    if (compilation.options.devServer === false) {
      continue;
    }

    const paths = getCompilationPaths(
      compilation,
      options.publicPath || compilation.options.output.publicPath || "",
    );

    if (
      !paths ||
      !pathname ||
      !paths.publicPathname ||
      !pathname.startsWith(paths.publicPathname)
    ) {
      continue;
    }

    const resolvedPath = memoizedResolvePath(
      `${paths.outputPath}\0${paths.publicPathname}\0${pathname}`,
      pathname,
      paths,
    );

    if (resolvedPath instanceof FilenameError) {
      throw resolvedPath;
    }

    let filename = resolvedPath;

    const { outputFileSystem } =
      /** @type {Compiler & { outputFileSystem: OutputFileSystem }} */
      (compilation.compiler);

    // A directory is answered with its index, as is a path ending in a slash
    // — unlike `send`, which redirects. An index that is a directory itself
    // is looked into in turn.
    let isIndex = pathname.endsWith("/");
    /** @type {FSStats | undefined} */
    let fileStats;

    for (;;) {
      if (isIndex) {
        if (index === undefined) {
          break;
        }

        filename = path.join(filename, index);
      }

      fileStats = await stat(outputFileSystem, filename);

      if (!fileStats || !fileStats.isDirectory()) {
        break;
      }

      fileStats = undefined;
      isIndex = true;
    }

    if (!fileStats || (!isIndex && filename.endsWith(path.sep))) {
      continue;
    }

    const { assetsInfo } = compilation;

    return {
      filename,
      extra: {
        immutable: assetsInfo
          ? assetsInfo.get(pathname.slice(paths.publicPathname.length))
              ?.immutable
          : false,
        outputFileSystem,
        stats: fileStats,
      },
    };
  }
}

const CACHE_CONTROL_NO_CACHE_REGEXP = /(?:^|,)\s*?no-cache\s*?(?:,|$)/;

/** @type {Record<number, string>} */
const statuses = {
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  416: "Range Not Satisfiable",
  500: "Internal Server Error",
};

/**
 * Answer what nothing after the middleware is there to: `404` for a request
 * it does not serve, the error's own status, or `500`, for an error.
 * @param {IncomingMessage} req request
 * @param {ServerResponse} res response
 * @param {(Error & { statusCode?: number, status?: number })=} err error
 */
function finalHandler(req, res, err) {
  if (getHeadersSent(res)) {
    destroyOutgoing(res);

    return;
  }

  const own = err && (err.statusCode || err.status);
  const status =
    typeof own === "number" && own >= 400 && own < 600 ? own : err ? 500 : 404;

  const body = Buffer.from(statuses[status] || String(status), "utf8");

  for (const name of getResponseHeaders(res)) {
    removeResponseHeader(res, name);
  }

  setStatusCode(res, status);
  setResponseHeader(res, "Content-Type", "text/plain; charset=utf-8");
  setResponseHeader(res, "Content-Security-Policy", "default-src 'none'");
  setResponseHeader(res, "X-Content-Type-Options", "nosniff");
  setResponseHeader(res, "Content-Length", body.byteLength);

  finish(res, getRequestMethod(req) === "HEAD" ? undefined : body);
}

const parseRangeHeaders = memorize(
  /**
   * @param {string} value value
   * @returns {-1 | -2 | Range[]} ranges
   */
  (value) => {
    const [len, rangeHeader] = value.split("|", 2);

    return parseRange(Number(len), rangeHeader, { combine: true });
  },
);

const MAX_MAX_AGE = 31536000000;

const DEFAULT_METHODS = ["GET", "HEAD"];

// The most ranges a `multipart/byteranges` answer is built for, as Apache's
// `MaxRanges` default: each one costs a read and a part header, and a request
// for more is answered with the whole file instead.
const MAX_RANGES = 200;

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
function ready(context, callback, req) {
  if (context.state) {
    callback(context.stats);

    return;
  }

  const name = (req && req.url) || callback.name;

  context.logger.info(`wait until bundle finished${name ? `: ${name}` : ""}`);
  context.callbacks.push(callback);
}

/**
 * @template {IncomingMessage} Request
 * @template {ServerResponse} Response
 * @param {FilledContext<Request, Response>} context context
 * @returns {Middleware<Request, Response>} wrapper
 */
function wrapper(context) {
  const strongTag = createStrongTags();

  return async function middleware(req, res, nextFn) {
    // Mounted with nothing after it — `http.createServer(instance)`, as the
    // README shows for `attach` — there is no `next` to hand a request the
    // middleware does not serve, or an error, to. It is answered here instead,
    // as a final handler would.
    /** @type {NextFunction} */
    const next =
      typeof nextFn === "function"
        ? nextFn
        : (err) =>
            finalHandler(
              req,
              res,
              /** @type {(Error & { statusCode?: number, status?: number }) | undefined} */ (
                err
              ),
            );

    // Intercept the Server-Sent Events handshake when the `hot` option is
    // enabled. `GET` only: a `HEAD` (or any other method) would be handed a
    // body and left hanging on a stream it cannot read.
    if (
      context.hot &&
      getRequestMethod(req) === "GET" &&
      hotPathMatch(getRequestURL(req), context.hot.path)
    ) {
      try {
        context.hot.handle(req, res);
      } catch (error) {
        return next(/** @type {NodeJS.ErrnoException} */ (error));
      }
      return;
    }

    /**
     * @param {NodeJS.ErrnoException=} err an error
     * @returns {Promise<void>}
     */
    async function goNext(err) {
      if (!context.options.serverSideRender) {
        return next(err);
      }

      return new Promise((resolve) => {
        ready(
          context,
          () => {
            // A build that failed outright left no stats to render with.
            if (!context.stats) {
              resolve(
                next(
                  err ||
                    new Error(
                      "The webpack build failed, so there is nothing to render",
                    ),
                ),
              );
              return;
            }

            setState(res, "webpack", { devMiddleware: context });
            resolve(next(err));
          },
          req,
        );
      });
    }

    const acceptedMethods = context.options.methods || DEFAULT_METHODS;

    initState(res);

    const method = getRequestMethod(req);

    if (method && !acceptedMethods.includes(method)) {
      await goNext();
      return;
    }

    /**
     * @param {string} message an error message
     * @param {number} status status
     * @param {Partial<SendErrorOptions<Request, Response>>=} options options
     * @returns {Promise<void>}
     */
    async function sendError(message, status, options) {
      if (context.options.forwardError) {
        if (!getHeadersSent(res)) {
          const headers = getResponseHeaders(res);

          for (let i = 0; i < headers.length; i++) {
            removeResponseHeader(res, headers[i]);
          }
        }

        const error =
          /** @type {Error & { statusCode: number }} */
          (new Error(message));
        error.statusCode = status;

        await goNext(error);

        // need the return for prevent to execute the code below and override the status and body set by user in the next middleware
        return;
      }

      // Too late for an error page: the status and part of the body are out
      // already — a `multipart/byteranges` body whose later range fails to
      // read, say. Cut the response off, so the client sees it incomplete
      // rather than waiting on it.
      if (getHeadersSent(res)) {
        getOutgoing(res).destroy();
        return;
      }

      const content = statuses[status] || String(status);
      let document = Buffer.from(
        `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>${escapeHtml(content)}</pre>
</body>
</html>`,
        "utf8",
      );

      // Clear existing headers
      const headers = getResponseHeaders(res);

      for (let i = 0; i < headers.length; i++) {
        removeResponseHeader(res, headers[i]);
      }

      if (options && options.headers) {
        const keys = Object.keys(options.headers);

        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const value = options.headers[key];

          if (typeof value !== "undefined") {
            setResponseHeader(res, key, value);
          }
        }
      }

      // Send basic response
      setStatusCode(res, status);
      setResponseHeader(res, "Content-Type", "text/html; charset=utf-8");
      setResponseHeader(res, "Content-Security-Policy", "default-src 'none'");
      setResponseHeader(res, "X-Content-Type-Options", "nosniff");

      let byteLength = Buffer.byteLength(document);

      if (options && options.modifyResponseData) {
        ({ data: document, byteLength } =
          /** @type {{ data: Buffer<ArrayBuffer>, byteLength: number }} */
          (options.modifyResponseData(req, res, document, byteLength)));
      }

      setResponseHeader(res, "Content-Length", byteLength);

      finish(res, document);
    }

    /**
     * @param {NodeJS.ErrnoException} error error
     * @param {string=} message override message
     * @param {number=} code override code
     * @returns {Promise<void>}
     */
    async function errorHandler(error, message = error.message, code = 500) {
      switch (error.code) {
        case "ENAMETOOLONG":
        case "ENOENT":
        case "ENOTDIR":
          await sendError(error.message, 404, {
            modifyResponseData: context.options.modifyResponseData,
          });
          break;
        default:
          await sendError(message, code, {
            modifyResponseData: context.options.modifyResponseData,
          });
          break;
      }
    }

    /**
     * @returns {string | string[] | undefined} something when conditional get exist
     */
    function isConditionalGET() {
      return (
        getRequestHeader(req, "if-match") ||
        getRequestHeader(req, "if-unmodified-since") ||
        getRequestHeader(req, "if-none-match") ||
        getRequestHeader(req, "if-modified-since")
      );
    }

    /**
     * @returns {boolean} true when precondition failure, otherwise false
     */
    function isPreconditionFailure() {
      // if-match
      const ifMatch = /** @type {string} */ (getRequestHeader(req, "if-match"));

      // A recipient MUST ignore If-Unmodified-Since if the request contains
      // an If-Match header field; the condition in If-Match is considered to
      // be a more accurate replacement for the condition in
      // If-Unmodified-Since, and the two are only combined for the sake of
      // interoperating with older intermediaries that might not implement If-Match.
      if (ifMatch) {
        if (ifMatch === "*") {
          return false;
        }

        const etag = getResponseHeader(res, "ETag");

        return (
          !etag ||
          parseTokenList(ifMatch).every(
            (match) =>
              match !== etag && match !== `W/${etag}` && `W/${match}` !== etag,
          )
        );
      }

      // if-unmodified-since
      const ifUnmodifiedSince =
        /** @type {string} */
        (getRequestHeader(req, "if-unmodified-since"));

      if (ifUnmodifiedSince) {
        const unmodifiedSince = parseHttpDate(ifUnmodifiedSince);

        // A recipient MUST ignore the If-Unmodified-Since header field if the
        // received field-value is not a valid HTTP-date.
        if (!Number.isNaN(unmodifiedSince)) {
          const lastModified = parseHttpDate(
            /** @type {string} */ (getResponseHeader(res, "Last-Modified")),
          );

          // `NaN` without a `Last-Modified`: the header is then ignored.
          return lastModified > unmodifiedSince;
        }
      }

      return false;
    }

    /**
     * @returns {boolean} is cachable
     */
    function isCachable() {
      const statusCode = getStatusCode(res);
      return (
        (statusCode >= 200 && statusCode < 300) ||
        statusCode === 304 ||
        // For Koa and Hono, because by default status code is 404, but we already found a file
        statusCode === 404
      );
    }

    /**
     * @param {import("http").OutgoingHttpHeaders} resHeaders res header
     * @returns {boolean} true when fresh, otherwise false
     */
    function isFresh(resHeaders) {
      // Always return stale when Cache-Control: no-cache to support end-to-end reload requests
      // https://tools.ietf.org/html/rfc2616#section-14.9.4
      const cacheControl =
        /** @type {string} */
        (getRequestHeader(req, "cache-control"));

      if (cacheControl && CACHE_CONTROL_NO_CACHE_REGEXP.test(cacheControl)) {
        return false;
      }

      // fields
      const noneMatch =
        /** @type {string} */
        (getRequestHeader(req, "if-none-match"));
      const modifiedSince =
        /** @type {string} */
        (getRequestHeader(req, "if-modified-since"));

      // unconditional request
      if (!noneMatch && !modifiedSince) {
        return false;
      }

      // if-none-match
      if (noneMatch && noneMatch !== "*") {
        if (!resHeaders.etag) {
          return false;
        }

        const matches = parseTokenList(noneMatch);

        let etagStale = true;

        for (let i = 0; i < matches.length; i++) {
          const match = matches[i];

          if (
            match === resHeaders.etag ||
            match === `W/${resHeaders.etag}` ||
            `W/${match}` === resHeaders.etag
          ) {
            etagStale = false;
            break;
          }
        }

        if (etagStale) {
          return false;
        }
      }

      // A recipient MUST ignore If-Modified-Since if the request contains an If-None-Match header field;
      // the condition in If-None-Match is considered to be a more accurate replacement for the condition in If-Modified-Since,
      // and the two are only combined for the sake of interoperating with older intermediaries that might not implement If-None-Match.
      if (noneMatch) {
        return true;
      }

      // if-modified-since
      if (modifiedSince) {
        const lastModified = resHeaders["last-modified"];

        //  A recipient MUST ignore the If-Modified-Since header field if the
        //  received field-value is not a valid HTTP-date, or if the request
        //  method is neither GET nor HEAD.
        const modifiedStale =
          !lastModified ||
          !(parseHttpDate(lastModified) <= parseHttpDate(modifiedSince));

        if (modifiedStale) {
          return false;
        }
      }

      return true;
    }

    /**
     * @returns {boolean} true when range is fresh, otherwise false
     */
    function isRangeFresh() {
      const ifRange =
        /** @type {string | undefined} */
        (getRequestHeader(req, "if-range"));

      if (!ifRange) {
        return true;
      }

      // An entity tag matches only a strong `ETag` exactly, a date only
      // `Last-Modified` exactly; without either nothing matches (RFC 9110).
      if (ifRange.includes('"')) {
        return (
          ifRange.startsWith('"') && ifRange === getResponseHeader(res, "ETag")
        );
      }

      const lastModified =
        /** @type {string | undefined} */
        (getResponseHeader(res, "Last-Modified"));

      return (
        lastModified !== undefined &&
        parseHttpDate(lastModified) === parseHttpDate(ifRange)
      );
    }

    /**
     * @returns {string | undefined} range header
     */
    function getRangeHeader() {
      const range = /** @type {string} */ (getRequestHeader(req, "range"));

      if (!range || !BYTES_RANGE_REGEXP.test(range)) {
        return undefined;
      }

      // Counted as written, before any are merged: 201 copies of one range
      // are still 201 asked for.
      if (range.split(",").length > MAX_RANGES) {
        context.logger.warn(
          `A 'Range' header with more than ${MAX_RANGES} ranges was provided. A regular response will be sent for this request.`,
        );

        return undefined;
      }

      return range;
    }

    /**
     * @param {Range} range range
     * @returns {[number, number]} offset and length
     */
    function getOffsetAndLenFromRange(range) {
      const offset = range.start;
      const len = range.end - range.start + 1;

      return [offset, len];
    }

    /**
     * @param {number} offset offset
     * @param {number} len len
     * @returns {[number, number]} start and end
     */
    function calcStartAndEnd(offset, len) {
      const start = offset;
      const end = Math.max(offset, offset + len - 1);

      return [start, end];
    }

    /**
     * @returns {Promise<void>}
     */
    async function processRequest() {
      // Pipe and SendFile
      /** @type {FilenameWithExtra | undefined} */
      let resolved;

      const requestUrl = /** @type {string} */ (getRequestURL(req));

      try {
        resolved = await getFilenameFromUrl(context, requestUrl);
      } catch (err) {
        // Fallback to 403 for unknown errors
        const errorCode =
          typeof err === "object" &&
          err !== null &&
          typeof (/** @type {FilenameError} */ (err).statusCode) !== "undefined"
            ? /** @type {FilenameError} */ (err).statusCode
            : undefined;

        if (errorCode === 403) {
          context.logger.error(`Malicious path "${requestUrl}".`);
        }

        await errorHandler(
          /** @type {NodeJS.ErrnoException} */ (err),
          errorCode === 400
            ? "Bad Request"
            : errorCode === 403
              ? "Forbidden"
              : undefined,
          errorCode,
        );
        return;
      }

      if (!resolved) {
        await goNext();
        return;
      }

      if (getHeadersSent(res)) {
        await goNext();
        return;
      }

      const { extra, filename } = resolved;
      const { size } = extra.stats;

      let len = size;
      let offset = 0;

      // Send logic
      if (context.options.headers) {
        let { headers } = context.options;

        if (typeof headers === "function") {
          headers = /** @type {NormalizedHeaders} */ (
            headers(req, res, context)
          );
        }

        /**
         * @type {{ key: string, value: string | number }[]}
         */
        const allHeaders = [];

        if (typeof headers !== "undefined") {
          if (!Array.isArray(headers)) {
            for (const name in headers) {
              allHeaders.push({ key: name, value: headers[name] });
            }

            headers = allHeaders;
          }

          for (const { key, value } of headers) {
            setResponseHeader(res, key, value);
          }
        }
      }

      if (!getResponseHeader(res, "Accept-Ranges")) {
        setResponseHeader(res, "Accept-Ranges", "bytes");
      }

      if (!getResponseHeader(res, "Cache-Control")) {
        const { control: cacheControl, immutable: cacheImmutable } =
          context.options.cache;

        let cacheControlValue;

        if (
          (cacheImmutable === undefined || cacheImmutable) &&
          extra.immutable
        ) {
          cacheControlValue = `public, max-age=${Math.floor(MAX_MAX_AGE / 1000)}, immutable`;
        } else if (typeof cacheControl === "boolean") {
          cacheControlValue = `public, max-age=${Math.floor(MAX_MAX_AGE / 1000)}`;
        } else if (typeof cacheControl === "number") {
          const maxAge = Math.min(Math.max(0, cacheControl), MAX_MAX_AGE);
          cacheControlValue = `public, max-age=${Math.floor(maxAge / 1000)}`;
        } else if (typeof cacheControl === "string") {
          cacheControlValue = cacheControl;
        } else if (cacheControl) {
          const maxAge =
            cacheControl.maxAge !== undefined
              ? Math.min(Math.max(0, cacheControl.maxAge), MAX_MAX_AGE)
              : MAX_MAX_AGE;

          cacheControlValue = `public, max-age=${Math.floor(maxAge / 1000)}`;

          if (cacheControl.immutable) {
            cacheControlValue += ", immutable";
          }
        }

        if (cacheControlValue) {
          setResponseHeader(res, "Cache-Control", cacheControlValue);
        }
      }

      if (
        context.options.cache.lastModified &&
        !getResponseHeader(res, "Last-Modified")
      ) {
        const modified = extra.stats.mtime.toUTCString();

        setResponseHeader(res, "Last-Modified", modified);
      }

      /** @type {number} */
      let start;
      /** @type {number} */
      let end;

      /** @type {undefined | Buffer | ReadStream | import("stream").Readable} */
      let bufferOrStream;
      /** @type {number | undefined} */
      let byteLength;
      // Whether the body has to be checked against the version of the file
      // its strong `ETag` describes, which came from another read.
      let isStronglyTagged = false;

      const rangeHeader = getRangeHeader();

      if (context.options.cache.etag && !getResponseHeader(res, "ETag")) {
        isStronglyTagged = context.options.cache.etag === "strong";

        let hash;

        // A strong tag is of the whole file, whatever range was asked for: it
        // validates the representation, so a `206` carries the same one as a
        // `200`. The file is only opened and read once its stream is, so a
        // file that can be stat'ed but not read fails here.
        try {
          hash = isStronglyTagged
            ? await strongTag(filename, extra, context.stats)
            : (await etag(extra.stats)).hash;
        } catch (error) {
          await errorHandler(/** @type {NodeJS.ErrnoException} */ (error));
          return;
        }

        setResponseHeader(res, "ETag", hash);
      }

      if (
        !getResponseHeader(res, "Content-Type") ||
        getStatusCode(res) === 404
      ) {
        removeResponseHeader(res, "Content-Type");
        // content-type name (like application/javascript; charset=utf-8) or false
        const contentType = context.mimeTypes.contentType(
          path.extname(filename),
        );

        // Only set content-type header if media type is known
        // https://tools.ietf.org/html/rfc7231#section-3.1.1.5
        if (contentType) {
          setResponseHeader(res, "Content-Type", contentType);
        } else if (context.options.mime.default) {
          setResponseHeader(res, "Content-Type", context.options.mime.default);
        }
      }

      // Conditional GET support
      if (isConditionalGET()) {
        if (isPreconditionFailure()) {
          await sendError("Precondition Failed", 412, {
            modifyResponseData: context.options.modifyResponseData,
          });
          return;
        }

        if (
          isCachable() &&
          isFresh({
            etag: /** @type {string | undefined} */ (
              getResponseHeader(res, "ETag")
            ),
            "last-modified":
              /** @type {string | undefined} */
              (getResponseHeader(res, "Last-Modified")),
          })
        ) {
          setStatusCode(res, 304);

          // Remove content header fields
          removeResponseHeader(res, "Content-Encoding");
          removeResponseHeader(res, "Content-Language");
          removeResponseHeader(res, "Content-Length");
          removeResponseHeader(res, "Content-Range");
          removeResponseHeader(res, "Content-Type");

          finish(res);
          return;
        }
      }

      let isPartialContent = false;

      if (rangeHeader) {
        let parsedRanges =
          /** @type {-1 | -2 | Range[]} */
          (parseRangeHeaders(`${size}|${rangeHeader}`));

        // If-Range support
        if (!isRangeFresh()) {
          parsedRanges = [];
        }

        if (parsedRanges === -1) {
          context.logger.error("Unsatisfiable range for 'Range' header.");

          setResponseHeader(
            res,
            "Content-Range",
            getValueContentRangeHeader("bytes", size),
          );

          await sendError("Range Not Satisfiable", 416, {
            headers: {
              "Content-Range": getResponseHeader(res, "Content-Range"),
            },
            modifyResponseData: context.options.modifyResponseData,
          });
          return;
        } else if (parsedRanges === -2) {
          context.logger.error(
            "A malformed 'Range' header was provided. A regular response will be sent for this request.",
          );
        } else if (parsedRanges.length > 1) {
          // Still more than one once overlapping and adjacent ranges are
          // merged: the parts of a `multipart/byteranges` body.
          setStatusCode(res, 206);
          removeResponseHeader(res, "Content-Range");

          let boundary;

          try {
            ({ bufferOrStream, byteLength, boundary } =
              createMultipartByteranges(
                filename,
                extra.outputFileSystem,
                /** @type {Range[]} */ (parsedRanges),
                size,
                /** @type {string | undefined} */
                (getResponseHeader(res, "Content-Type")),
              ));
          } catch (error) {
            await errorHandler(/** @type {NodeJS.ErrnoException} */ (error));
            return;
          }

          // Removed first: on some frameworks setting a header adds a value.
          removeResponseHeader(res, "Content-Type");
          setResponseHeader(
            res,
            "Content-Type",
            `multipart/byteranges; boundary=${boundary}`,
          );

          isPartialContent = true;
        }

        if (parsedRanges !== -2 && parsedRanges.length === 1) {
          // Content-Range
          setStatusCode(res, 206);
          setResponseHeader(
            res,
            "Content-Range",
            getValueContentRangeHeader(
              "bytes",
              size,
              /** @type {Range[]} */ (parsedRanges)[0],
            ),
          );

          isPartialContent = true;

          [offset, len] = getOffsetAndLenFromRange(parsedRanges[0]);
        }
      }

      // Already the body when it is `multipart/byteranges`.
      if (!bufferOrStream) {
        [start, end] = calcStartAndEnd(offset, len);

        try {
          if (
            method === "HEAD" &&
            !context.options.modifyResponseData &&
            typeof extra.outputFileSystem.createReadStream === "function"
          ) {
            // Nothing will be sent or handed to a hook: not even opened. Only
            // where the body would be a stream, which a `HEAD` never reads
            // either; a file system that reads whole still reports a failure.
            byteLength = len;
          } else if (
            size <= SMALL_FILE_SIZE &&
            typeof extra.outputFileSystem.readFile === "function"
          ) {
            bufferOrStream = (
              await readFile(extra.outputFileSystem, filename)
            ).subarray(start, start + len);

            // Shortened by a rebuild since its size was read: an error, not a
            // body shorter than the `Content-Range` it would go out under.
            if (bufferOrStream.byteLength !== len) {
              throw changedError(filename);
            }

            byteLength = len;
          } else {
            ({ bufferOrStream, byteLength } = createReadStreamOrReadFile(
              filename,
              extra.outputFileSystem,
              start,
              end,
              len,
            ));
          }
        } catch (error) {
          await errorHandler(/** @type {NodeJS.ErrnoException} */ (error));
          return;
        }
      }

      // A strong tag came from another read, and a rebuild can write the file
      // in between: the body is checked against the version it describes. A
      // stream, as it is sent; a buffer, read whole already, before it is.
      if (isStronglyTagged && method !== "HEAD") {
        if (isStream(bufferOrStream)) {
          bufferOrStream = sentUnchanged(
            /** @type {import("stream").Readable} */ (bufferOrStream),
            extra.outputFileSystem,
            filename,
            extra.stats,
          );
        } else {
          const now = await stat(extra.outputFileSystem, filename);

          if (!now || !isSameVersion(extra.stats, now)) {
            await errorHandler(changedError(filename));
            return;
          }
        }
      }

      // The stream `modifyResponseData` was handed, when it handed back
      // another one, which may still be reading from it: closed with the
      // response rather than before it.
      /** @type {import("stream").Readable | undefined} */
      let source;

      if (context.options.modifyResponseData) {
        const original = bufferOrStream;

        try {
          ({ data: bufferOrStream, byteLength } =
            context.options.modifyResponseData(
              req,
              res,
              /** @type {Buffer | import("stream").Readable} */ (
                bufferOrStream
              ),
              /** @type {number} */
              (byteLength),
            ));
        } catch (error) {
          if (isStream(original)) {
            destroyStream(/** @type {ReadStream} */ (original), true);
          }

          throw error;
        }

        if (original !== bufferOrStream && isStream(original)) {
          if (isStream(bufferOrStream)) {
            source = /** @type {import("stream").Readable} */ (original);
          } else {
            // Replaced by a buffer, so nothing will read it: closed rather
            // than left holding its file open.
            destroyStream(/** @type {ReadStream} */ (original), true);
          }
        }
      }

      /**
       * Close the body, and the stream it was made from, when they are done
       * with or will never be read.
       */
      const closeBody = () => {
        if (isStream(bufferOrStream)) {
          destroyStream(/** @type {ReadStream} */ (bufferOrStream), true);
        }

        if (source) {
          destroyStream(/** @type {ReadStream} */ (source), true);
        }
      };

      setResponseHeader(
        res,
        "Content-Length",
        /** @type {number} */
        (byteLength),
      );

      if (method === "HEAD") {
        // No body, so nothing will read the stream: closed, or every `HEAD`
        // would hold a file open for the life of the process.
        closeBody();

        if (!isPartialContent) {
          setStatusCode(res, 200);
        }

        finish(res);
        return;
      }

      if (!isPartialContent) {
        setStatusCode(res, 200);
      }

      const isPipeSupports =
        typeof (
          /** @type {import("fs").ReadStream} */ (bufferOrStream).pipe
        ) === "function";

      if (!isPipeSupports) {
        send(res, /** @type {Buffer} */ (bufferOrStream));
        return;
      }

      const outgoing = getOutgoing(res);

      // The client went away while the file was being found — an HTTP/2
      // stream reset, or a request that waited on a build. Piped into a
      // response that is closed, the stream would wait forever on a `drain`
      // that never comes, holding its file open, and `finished()` never calls
      // back for an HTTP/2 response closed before it was asked.
      if (outgoing && isConnectionClosed(outgoing)) {
        closeBody();
        return;
      }

      let isFailed = false;

      /**
       * A failure of the body, or of the stream a `modifyResponseData` hook
       * made it from: `pipe()` does not pass an error on from one to the
       * other, so the body would otherwise wait forever on a source that has
       * stopped. Answered once, whichever of the two failed first.
       * @param {Error} error error
       */
      const onBodyError = (error) => {
        if (isFailed) {
          return;
        }

        isFailed = true;

        context.logger.error("Stream error:", error);
        // clean up stream early
        closeBody();

        // A stream can fail part way — a `multipart/byteranges` body whose
        // later range cannot be read — when there is no error page left to
        // send. `sendError` cuts such a response off; where a framework does
        // not report the headers as sent, sending the page throws, and the
        // response is cut off here instead of the error going unhandled.
        errorHandler(/** @type {NodeJS.ErrnoException} */ (error)).catch(() => {
          destroyOutgoing(res);
        });
      };

      // Error handling
      /** @type {import("fs").ReadStream} */
      (bufferOrStream).on("error", onBodyError);

      if (source) {
        source.on("error", onBodyError);
      }

      pipe(res, /** @type {ReadStream} */ (bufferOrStream));

      if (outgoing) {
        // Response finished, cleanup
        finished(outgoing, (err) => {
          if (err) {
            context.logger.error("Stream error:", err);
          }

          closeBody();
        });
      }
    }

    // `ready` does not wait on what it calls, so a rejection here would go
    // unhandled, and end the process. Answered as an error instead, or, when
    // that is too late, by cutting the response off.
    ready(
      context,
      () =>
        processRequest().catch((error) => {
          context.logger.error(
            `Failed to serve "${getRequestURL(req)}": ${error && error.message}`,
          );

          return errorHandler(
            /** @type {NodeJS.ErrnoException} */ (error),
            "Internal Server Error",
          ).catch(() => {
            destroyOutgoing(res);
          });
        }),
      req,
    );
  };
}

module.exports.getFilenameFromUrl = getFilenameFromUrl;
module.exports.ready = ready;
module.exports.wrapper = wrapper;
