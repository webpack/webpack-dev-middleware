import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";

import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import webpack from "webpack";
import { WebSocketServer } from "ws";

import openEditorUrl from "../client-src/utils/open-editor-url";
import ownServerUrl from "../client-src/utils/own-server-url";
import middleware from "../src";
import { createEventStream } from "../src/hot";
import { etag as entityTag, isUpgradeAllowed, resolveCors } from "../src/utils";

import webpackConfig from "./fixtures/webpack.config";
import getCompiler from "./helpers/getCompiler";

// Requests a server must survive, or must not hold on to: each one here once
// ended the process, or kept a file, a stream or a client alive.

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

const WS_HANDSHAKE =
  "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

/**
 * @param {string} name output folder
 * @param {EXPECTED_ANY=} extra configuration on top of the fixture's
 * @returns {EXPECTED_ANY} compiler
 */
function compilerFor(name, extra = {}) {
  return getCompiler({
    ...webpackConfig,
    // Over the size up to which files are read whole when a body is not
    // cached: the tests about the stream a bigger file is sent as also take
    // `readFile` away, so the body cache is not used.
    plugins: [
      ...(webpackConfig.plugins || []),
      new webpack.BannerPlugin({ banner: "x".repeat(64 * 1024) }),
    ],
    output: {
      ...webpackConfig.output,
      path: path.resolve(__dirname, `./outputs/hardening-${name}`),
    },
    ...extra,
  });
}

/**
 * A logger that keeps the last "(N active)" count it was told.
 * @returns {{ console: EXPECTED_ANY, active: () => number }} logger
 */
function activeCounter() {
  let active = 0;
  const record = (...args) => {
    const match = /\((\d+) active\)/.exec(args.join(" "));

    if (match) {
      active = Number(match[1]);
    }
  };

  return {
    console: {
      log: record,
      info: record,
      warn: () => {},
      error: () => {},
      debug: () => {},
      trace: () => {},
      group: () => {},
      groupEnd: () => {},
      groupCollapsed: () => {},
      status: () => {},
      profile: () => {},
      profileEnd: () => {},
      clear: () => {},
    },
    active: () => active,
  };
}

/**
 * @param {EXPECTED_ANY} server server
 * @returns {Promise<number>} port
 */
function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/**
 * @param {EXPECTED_ANY} instance middleware
 * @returns {Promise<void>} resolved once the first build is done
 */
function waitUntilValid(instance) {
  return new Promise((resolve) => {
    instance.waitUntilValid(() => resolve());
  });
}

/**
 * @param {EXPECTED_ANY} instance middleware
 * @param {EXPECTED_ANY} server server
 * @returns {Promise<void>} resolved once both are closed
 */
function closeAll(instance, server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }

    server.close(() => {
      instance.close(() => resolve());
    });
  });
}

/**
 * @param {number} ms milliseconds
 * @returns {Promise<void>} resolved after them
 */
const delay = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * A request, and everything about its response the tests look at. Settles
 * however the response ends — whole, cut off, or never started.
 * @param {number} port port
 * @param {string} urlPath path
 * @param {Record<string, string>=} headers headers
 * @param {string=} method method
 * @returns {Promise<{ status: number, headers: EXPECTED_ANY, length: string | undefined, body: Buffer, text: string, complete: boolean }>} response
 */
const fetchBody = (port, urlPath, headers = {}, method = "GET") =>
  new Promise((resolve) => {
    http
      .request({ port, path: urlPath, headers, method }, (res) => {
        /** @type {Buffer[]} */
        const chunks = [];

        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", () => {});
        res.on("close", () => {
          const body = Buffer.concat(chunks);

          resolve({
            status: /** @type {number} */ (res.statusCode),
            headers: res.headers,
            length: res.headers["content-length"],
            body,
            text: body.toString(),
            complete: res.complete,
          });
        });
      })
      .on("error", () =>
        resolve({
          status: 0,
          headers: {},
          length: undefined,
          body: Buffer.alloc(0),
          text: "",
          complete: false,
        }),
      )
      .end();
  });

describe("hardening", () => {
  /** @type {Error[]} */
  let uncaught;
  const onUncaught = (/** @type {Error} */ error) => {
    uncaught.push(error);
  };

  beforeEach(() => {
    uncaught = [];
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
  });

  afterEach(() => {
    process.removeListener("uncaughtException", onUncaught);
    process.removeListener("unhandledRejection", onUncaught);
  });

  describe("attach(server)", () => {
    it("closes an upgrade outside hot.path, and survives it being reset", async () => {
      const instance = middleware(compilerFor("ws-attach"), {
        hot: { transport: "ws" },
      });
      const server = http.createServer((req, res) =>
        instance(req, res, () => {
          res.statusCode = 404;
          res.end();
        }),
      );

      instance.attach(server);

      const port = await listen(server);

      await waitUntilValid(instance);

      const closedByServer = await new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(`GET /anything HTTP/1.1\r\nHost: x\r\n${WS_HANDSHAKE}`);
        });

        socket.on("error", () => {});
        socket.on("close", () => resolve(true));
        setTimeout(() => {
          socket.resetAndDestroy();
          resolve(false);
        }, 1000);
      });

      await delay(100);

      expect(closedByServer).toBe(true);
      expect(uncaught).toEqual([]);

      await closeAll(instance, server);
    });

    it("leaves an upgrade outside hot.path to another listener", async () => {
      const instance = middleware(compilerFor("ws-attach-other"), {
        hot: { transport: "ws" },
      });
      const server = http.createServer();

      instance.attach(server);
      server.on("upgrade", (req, socket) => {
        socket.end("HTTP/1.1 418 I'm a teapot\r\nContent-Length: 0\r\n\r\n");
      });

      const port = await listen(server);

      await waitUntilValid(instance);

      const answer = await new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(`GET /other HTTP/1.1\r\nHost: x\r\n${WS_HANDSHAKE}`);
        });

        socket.on("data", (data) =>
          resolve(data.toString().split("\r\n", 1)[0]),
        );
        socket.on("error", () => resolve("error"));
      });

      expect(answer).toBe("HTTP/1.1 418 I'm a teapot");

      await closeAll(instance, server);
    });
  });

  describe("serving assets", () => {
    /**
     * A server for a small file, up to the size that is read whole.
     * @param {string} name output folder
     * @param {EXPECTED_ANY=} options middleware options
     * @returns {Promise<EXPECTED_ANY>} instance, server, port, file system and the file's content
     */
    async function smallFileServer(name, options = {}) {
      const instance = middleware(compilerFor(name), options);
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const content = Buffer.from("small ".repeat(1000));

      ofs.writeFileSync(
        path.resolve(__dirname, `./outputs/hardening-${name}/small.js`),
        content,
      );

      return { instance, server, port, ofs, content };
    }

    it("reads a small file whole, in one call, rather than streaming it", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("small");
      const { createReadStream } = ofs;
      let streamed = 0;

      ofs.createReadStream = (...args) => {
        streamed++;

        return createReadStream.apply(ofs, args);
      };

      const whole = await fetchBody(port, "/small.js");
      const part = await fetchBody(port, "/small.js", { range: "bytes=6-10" });

      ofs.createReadStream = createReadStream;

      expect(streamed).toBe(0);
      expect(whole.status).toBe(200);
      expect(whole.body.equals(content)).toBe(true);
      expect(Number(whole.headers["content-length"])).toBe(content.length);
      expect(part.status).toBe(206);
      expect(part.text).toBe("small");
      expect(part.headers["content-range"]).toBe(
        `bytes 6-10/${content.length}`,
      );

      await closeAll(instance, server);
    });

    it("hands modifyResponseData a small file as a buffer", async () => {
      /** @type {EXPECTED_ANY} */
      let handed;
      const { instance, server, port, content } = await smallFileServer(
        "small-modify",
        {
          modifyResponseData: (req, res, data, byteLength) => {
            handed = data;

            return { data, byteLength };
          },
        },
      );

      const { status, body } = await fetchBody(port, "/small.js");

      expect(status).toBe(200);
      expect(Buffer.isBuffer(handed)).toBe(true);
      expect(body.equals(content)).toBe(true);

      await closeAll(instance, server);
    });

    it("answers a small file shortened before it is read with a 500", async () => {
      const { instance, server, port, ofs } =
        await smallFileServer("small-shortened");
      const { readFile } = ofs;

      // Written shorter by a rebuild between its stat and its read.
      ofs.readFile = (file, callback) => callback(null, Buffer.from("small"));

      const whole = await fetchBody(port, "/small.js");
      const part = await fetchBody(port, "/small.js", {
        range: "bytes=0-99",
      });

      ofs.readFile = readFile;

      expect(whole.status).toBe(500);
      expect(part.status).toBe(500);

      await closeAll(instance, server);
    });

    it("answers a failed read of a small file with a 500", async () => {
      const { instance, server, port, ofs } =
        await smallFileServer("small-error");
      const { readFile } = ofs;

      ofs.readFile = (file, callback) => callback(new Error("read failed"));

      const { status } = await fetchBody(port, "/small.js");

      ofs.readFile = readFile;

      expect(status).toBe(500);

      await closeAll(instance, server);
    });

    /**
     * @param {EXPECTED_ANY} ofs output file system
     * @returns {{ reads: () => Record<string, number>, restore: () => void }} the reads of each file, by name
     */
    function countReads(ofs) {
      const { readFile } = ofs;
      /** @type {Record<string, number>} */
      const reads = {};

      ofs.readFile = (
        /** @type {string} */ file,
        /** @type {EXPECTED_ANY} */ callback,
      ) => {
        const name = path.basename(file);

        reads[name] = (reads[name] || 0) + 1;
        readFile.call(ofs, file, callback);
      };

      return {
        reads: () => reads,
        restore: () => {
          ofs.readFile = readFile;
        },
      };
    }

    it("reads a file once, and again only when it changes", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("cached");
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-cached/small.js",
      );
      const { reads, restore } = countReads(ofs);

      const first = await fetchBody(port, "/small.js");
      const second = await fetchBody(port, "/small.js");
      const part = await fetchBody(port, "/small.js", { range: "bytes=6-10" });

      expect(reads()["small.js"]).toBe(1);

      // Same length, other bytes, written a minute later: another version.
      const changed = Buffer.alloc(content.length, 121);
      const modified = new Date(Date.now() + 60000);

      ofs.writeFileSync(file, changed);
      ofs.utimesSync(file, modified, modified);

      const third = await fetchBody(port, "/small.js");

      restore();

      expect(first.body.equals(content)).toBe(true);
      expect(second.body.equals(content)).toBe(true);
      expect(part.status).toBe(206);
      expect(part.text).toBe("small");
      expect(third.body.equals(changed)).toBe(true);
      expect(reads()["small.js"]).toBe(2);

      await closeAll(instance, server);
    });

    it("reads a file once for requests that arrive together", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("cached-together");
      const { reads, restore } = countReads(ofs);

      const responses = await Promise.all([
        fetchBody(port, "/small.js"),
        fetchBody(port, "/small.js"),
        fetchBody(port, "/small.js"),
      ]);

      restore();

      for (const { status, body } of responses) {
        expect(status).toBe(200);
        expect(body.equals(content)).toBe(true);
      }

      expect(reads()["small.js"]).toBe(1);

      await closeAll(instance, server);
    });

    it("reads every file again after a build", async () => {
      const { instance, server, port, ofs } =
        await smallFileServer("cached-build");
      const { reads, restore } = countReads(ofs);

      await fetchBody(port, "/small.js");
      await fetchBody(port, "/bundle.js");

      instance.invalidate();
      await waitUntilValid(instance);

      await fetchBody(port, "/small.js");
      await fetchBody(port, "/bundle.js");

      restore();

      expect(reads()).toEqual({ "small.js": 2, "bundle.js": 2 });

      await closeAll(instance, server);
    });

    it("keeps no failed read", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("cached-error");
      const { readFile } = ofs;

      ofs.readFile = (file, callback) => callback(new Error("read failed"));

      const failed = await fetchBody(port, "/small.js");

      ofs.readFile = readFile;

      const read = await fetchBody(port, "/small.js");

      expect(failed.status).toBe(500);
      expect(read.status).toBe(200);
      expect(read.body.equals(content)).toBe(true);

      await closeAll(instance, server);
    });

    it("keeps no read whose check afterwards failed", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("cached-check-error");
      const { readFile, stat } = ofs;
      let reads = 0;
      let checking = false;

      // The read succeeds; the stat that checks it afterwards fails, once.
      ofs.readFile = (
        /** @type {string} */ name,
        /** @type {EXPECTED_ANY} */ callback,
      ) => {
        readFile.call(ofs, name, (/** @type {EXPECTED_ANY[]} */ ...args) => {
          checking = ++reads === 1;
          callback(...args);
        });
      };
      ofs.stat = (
        /** @type {string} */ name,
        /** @type {EXPECTED_ANY} */ callback,
      ) => {
        if (checking) {
          checking = false;

          const error = /** @type {NodeJS.ErrnoException} */ (
            new Error("EIO: i/o error")
          );

          error.code = "EIO";
          callback(error);

          return;
        }

        stat.call(ofs, name, callback);
      };

      const failed = await fetchBody(port, "/small.js");
      const read = await fetchBody(port, "/small.js");

      ofs.readFile = readFile;
      ofs.stat = stat;

      expect(failed.status).toBe(500);
      expect(read.status).toBe(200);
      expect(read.body.equals(content)).toBe(true);

      await closeAll(instance, server);
    });

    it("keeps no read of a file written while it was read", async () => {
      const { instance, server, port, ofs, content } =
        await smallFileServer("cached-written");
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-cached-written/small.js",
      );
      const { readFile } = ofs;
      const changed = Buffer.alloc(content.length, 121);
      let reads = 0;

      // Written with other bytes of the same length right after it is read:
      // what was read is not the version it is stat'ed as afterwards.
      ofs.readFile = (
        /** @type {string} */ name,
        /** @type {EXPECTED_ANY} */ callback,
      ) => {
        readFile.call(
          ofs,
          name,
          (
            /** @type {EXPECTED_ANY} */ error,
            /** @type {EXPECTED_ANY} */ data,
          ) => {
            if (++reads === 1) {
              const modified = new Date(Date.now() + 60000);

              ofs.writeFileSync(file, changed);
              ofs.utimesSync(file, modified, modified);
            }

            callback(error, data);
          },
        );
      };

      const first = await fetchBody(port, "/small.js");
      const second = await fetchBody(port, "/small.js");

      ofs.readFile = readFile;

      expect(first.body.equals(content)).toBe(true);
      expect(second.body.equals(changed)).toBe(true);
      expect(reads).toBe(2);

      await closeAll(instance, server);
    });

    it("hands modifyResponseData a body of its own, never a cached one", async () => {
      /** @type {Buffer[]} */
      const handed = [];
      const { instance, server, port, content } = await smallFileServer(
        "cached-modify",
        {
          modifyResponseData: (req, res, data, byteLength) => {
            handed.push(Buffer.from(data));
            // Changed in place, as a hook may.
            data.fill(122);

            return { data, byteLength };
          },
        },
      );

      await fetchBody(port, "/small.js");
      await fetchBody(port, "/small.js");

      expect(handed).toHaveLength(2);
      expect(handed[0].equals(content)).toBe(true);
      expect(handed[1].equals(content)).toBe(true);

      await closeAll(instance, server);
    });

    it("streams a file over the size it caches, and drops the least recently used past the total", async () => {
      const { instance, server, port, ofs } =
        await smallFileServer("cached-limits");
      const dir = path.resolve(__dirname, "./outputs/hardening-cached-limits");
      const MiB = 1024 * 1024;

      for (const name of ["a", "b", "c", "d", "e"]) {
        ofs.writeFileSync(
          path.join(dir, `${name}.js`),
          Buffer.alloc(16 * MiB, 97),
        );
      }

      ofs.writeFileSync(
        path.join(dir, "big.js"),
        Buffer.alloc(16 * MiB + 1, 98),
      );

      const { reads, restore } = countReads(ofs);
      const { createReadStream } = ofs;
      let streamed = 0;

      ofs.createReadStream = (...args) => {
        streamed++;

        return createReadStream.apply(ofs, args);
      };

      const big = await fetchBody(port, "/big.js");

      // 64 MiB together: a, b, c and d fit, e pushes a out.
      for (const name of ["a", "b", "c", "d", "e", "e", "b", "a"]) {
        expect((await fetchBody(port, `/${name}.js`)).status).toBe(200);
      }

      ofs.createReadStream = createReadStream;
      restore();

      expect(big.status).toBe(200);
      expect(big.body).toHaveLength(16 * MiB + 1);
      expect(streamed).toBe(1);
      expect(reads()).toEqual({
        "a.js": 2,
        "b.js": 1,
        "c.js": 1,
        "d.js": 1,
        "e.js": 1,
      });

      await closeAll(instance, server);
    });

    it("opens no file for a HEAD request", async () => {
      const instance = middleware(compilerFor("head"));
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const original = ofs.createReadStream;
      /** @type {EXPECTED_ANY[]} */
      const streams = [];

      ofs.createReadStream = (...args) => {
        const stream = original.apply(ofs, args);

        streams.push(stream);

        return stream;
      };

      const { status, headers } = await fetchBody(
        port,
        "/bundle.js",
        {},
        "HEAD",
      );

      ofs.createReadStream = original;

      expect(status).toBe(200);
      expect(Number(headers["content-length"])).toBe(
        ofs.statSync(
          path.resolve(__dirname, "./outputs/hardening-head/bundle.js"),
        ).size,
      );
      expect(streams).toHaveLength(0);

      await closeAll(instance, server);
    });

    it("reports a read failure for a HEAD request on a file system without streams", async () => {
      const instance = middleware(compilerFor("head-no-stream"));
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const { createReadStream, readFileSync } = ofs;

      ofs.createReadStream = undefined;
      ofs.readFileSync = () => {
        throw new Error("read failed");
      };

      const { status } = await fetchBody(port, "/bundle.js", {}, "HEAD");

      ofs.createReadStream = createReadStream;
      ofs.readFileSync = readFileSync;

      expect(status).toBe(500);

      await closeAll(instance, server);
    });

    it("closes a stream modifyResponseData replaced", async () => {
      /** @type {EXPECTED_ANY} */
      let replaced;
      const instance = middleware(compilerFor("modify"), {
        modifyResponseData: (req, res, data) => {
          replaced = data;

          return { data: Buffer.from("replaced"), byteLength: 8 };
        },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const { text } = await fetchBody(port, "/bundle.js");

      expect(text).toBe("replaced");
      expect(replaced.destroyed).toBe(true);

      await closeAll(instance, server);
    });

    it("answers a strong ETag read error with a 500 rather than crashing", async () => {
      const outputFileSystem = {
        ...fs,
        createReadStream: (/** @type {string} */ filename, options) => {
          if (!filename.endsWith("bundle.js")) {
            return fs.createReadStream(filename, options);
          }

          const stream = new Readable({ read() {} });

          setImmediate(() => {
            stream.destroy(
              Object.assign(new Error("EACCES: permission denied"), {
                code: "EACCES",
              }),
            );
          });

          return stream;
        },
      };
      const instance = middleware(compilerFor("etag-error"), {
        writeToDisk: true,
        outputFileSystem,
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const { status } = await fetchBody(port, "/bundle.js");

      await delay(50);

      expect(status).toBe(500);
      expect(uncaught).toEqual([]);

      await closeAll(instance, server);
    });

    it("hashes a strong ETag without holding the file, and streams the body", async () => {
      const instance = middleware(compilerFor("etag-strong"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const expected = ofs.readFileSync(
        path.resolve(__dirname, "./outputs/hardening-etag-strong/bundle.js"),
      );
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        return original.apply(ofs, args);
      };

      const { body, headers } = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      expect(body.equals(expected)).toBe(true);
      expect(headers.etag).toBe((await entityTag(expected)).hash);
      // Once for the tag, once for the body.
      expect(opened).toBe(2);

      await closeAll(instance, server);
    });

    it("does not leak a file when an HTTP/2 request is reset", async () => {
      const instance = middleware(compilerFor("h2"), { writeToDisk: true });
      // An asynchronous middleware ahead of this one, as `serve-static` is.
      const server = http2.createServer((req, res) => {
        setTimeout(() => instance(req, res, () => {}), 5);
      });
      const port = await listen(server);

      await waitUntilValid(instance);

      const outputFile = path.resolve(
        __dirname,
        "./outputs/hardening-h2/bundle.js",
      );
      const openDescriptors = () =>
        fs.readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return fs.readlinkSync(`/proc/self/fd/${fd}`) === outputFile;
          } catch {
            return false;
          }
        }).length;

      const client = http2.connect(`http://127.0.0.1:${port}`);

      for (let i = 0; i < 20; i++) {
        const req = client.request({ ":path": "/bundle.js" });

        req.on("error", () => {});
        req.close(http2.constants.NGHTTP2_CANCEL);
      }

      await delay(500);
      client.close();
      await delay(100);

      if (fs.existsSync("/proc/self/fd")) {
        expect(openDescriptors()).toBe(0);
      }

      await new Promise((resolve) => {
        server.close(() => instance.close(resolve));
      });
    });
  });

  describe("the Server-Sent Events endpoint", () => {
    it("does not register a request pipelined behind the stream", async () => {
      const counter = activeCounter();
      const instance = middleware(
        compilerFor("sse-pipelined", {
          infrastructureLogging: { level: "log", console: counter.console },
        }),
        { hot: true },
      );
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          "GET /__webpack_hmr HTTP/1.1\r\nHost: x\r\n\r\n".repeat(20),
        );
      });

      socket.resume();
      await delay(300);

      expect(counter.active()).toBe(1);

      socket.destroy();
      await delay(50);
      await closeAll(instance, server);
    });

    it("does not register a reset HTTP/2 stream", async () => {
      const counter = activeCounter();
      const instance = middleware(
        compilerFor("sse-h2", {
          infrastructureLogging: { level: "log", console: counter.console },
        }),
        { hot: true },
      );
      const server = http2.createServer((req, res) => {
        setTimeout(() => instance(req, res, () => {}), 5);
      });
      const port = await listen(server);

      await waitUntilValid(instance);

      const client = http2.connect(`http://127.0.0.1:${port}`);

      for (let i = 0; i < 10; i++) {
        const req = client.request({ ":path": "/__webpack_hmr" });

        req.on("error", () => {});
        req.close(http2.constants.NGHTTP2_CANCEL);
      }

      await delay(300);

      expect(counter.active()).toBe(0);

      client.close();
      await new Promise((resolve) => {
        server.close(() => instance.close(resolve));
      });
    });

    it("drops a client a listener ends or throws on", async () => {
      const stream = createEventStream(60000, { log() {}, warn() {} });
      const server = http.createServer((req, res) => {
        try {
          stream.handler(req, res);
        } catch {
          // what the middleware hands to `next`
        }
      });
      const port = await listen(server);
      let mode = "end";

      stream.onConnect((client) => {
        if (mode === "end") {
          client.end();
        } else {
          throw new Error("refused");
        }
      });

      for (const each of ["end", "throw"]) {
        mode = each;

        await fetchBody(port, "/__webpack_hmr");

        expect(stream.hasClients()).toBe(false);
      }

      stream.close();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    });
  });

  describe("same origin, for the WebSocket upgrade", () => {
    const grant = resolveCors(false);
    /**
     * @param {boolean} encrypted whether the request came in over TLS
     * @param {string} origin the origin it carried
     * @returns {EXPECTED_ANY} request
     */
    const request = (encrypted, origin) => ({
      socket: { encrypted },
      headers: { host: "127.0.0.2", origin },
    });

    it("is not the other scheme on the same host", () => {
      expect(isUpgradeAllowed(grant, request(true, "http://127.0.0.2"))).toBe(
        false,
      );
      expect(isUpgradeAllowed(grant, request(false, "ftp://127.0.0.2"))).toBe(
        false,
      );
    });

    it("is the scheme the request arrived on", () => {
      expect(isUpgradeAllowed(grant, request(true, "https://127.0.0.2"))).toBe(
        true,
      );
      expect(isUpgradeAllowed(grant, request(false, "http://127.0.0.2"))).toBe(
        true,
      );
      // Through a proxy that terminates TLS.
      expect(isUpgradeAllowed(grant, request(false, "https://127.0.0.2"))).toBe(
        true,
      );
    });
  });

  describe("honoWrapper", () => {
    it("passes on a WebSocket handshake @hono/node-server has no response for", async () => {
      const instance = middleware.honoWrapper(compilerFor("hono-ws"), {
        hot: true,
      });
      const app = new Hono();

      app.use(instance);

      const server = createAdaptorServer({
        fetch: app.fetch,
        websocket: { server: new WebSocketServer({ noServer: true }) },
      });
      const port = await listen(server);

      await new Promise((resolve) => {
        instance.devMiddleware.waitUntilValid(resolve);
      });

      const answer = await new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(`GET /bundle.js HTTP/1.1\r\nHost: x\r\n${WS_HANDSHAKE}`);
        });

        socket.on("data", (data) => {
          resolve(data.toString().split("\r\n", 1)[0]);
          socket.destroy();
        });
        socket.on("error", () => resolve("error"));
      });

      await delay(50);

      expect(answer).toBe("HTTP/1.1 404 Not Found");
      expect(uncaught).toEqual([]);

      await closeAll(instance.devMiddleware, server);
    });

    it("hands onConnect the request's headers, and forgets a client it ends", async () => {
      const counter = activeCounter();
      const instance = middleware.honoWrapper(
        compilerFor("hono-onconnect", {
          infrastructureLogging: { level: "log", console: counter.console },
        }),
        { hot: true },
      );
      /** @type {EXPECTED_ANY[]} */
      const origins = [];

      instance.devMiddleware.onConnect((client, req) => {
        origins.push(req.headers.origin);

        if (req.headers.origin !== "http://localhost") {
          client.end();
        }
      });

      const app = new Hono();

      app.use(instance);

      const server = createAdaptorServer({ fetch: app.fetch });
      const port = await listen(server);

      await new Promise((resolve) => {
        instance.devMiddleware.waitUntilValid(resolve);
      });

      const { text } = await fetchBody(port, "/__webpack_hmr", {
        origin: "http://elsewhere.example",
      });

      await delay(50);

      expect(origins).toEqual(["http://elsewhere.example"]);
      expect(text).not.toContain("sync");
      expect(counter.active()).toBe(0);

      await closeAll(instance.devMiddleware, server);
    });

    it("forgets a client that hangs up behind another wrapper", async () => {
      const counter = activeCounter();
      const instance = middleware.honoWrapper(
        compilerFor("hono-two", {
          infrastructureLogging: { level: "log", console: counter.console },
        }),
        { hot: true },
      );
      const earlier = middleware.honoWrapper(compilerFor("hono-two-earlier"));
      const app = new Hono();

      app.use(earlier);
      app.use(instance);

      const server = createAdaptorServer({ fetch: app.fetch });
      const port = await listen(server);

      await new Promise((resolve) => {
        instance.devMiddleware.waitUntilValid(resolve);
      });

      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => {
          const req = http.get({ port, path: "/__webpack_hmr" }, (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          });
        });
      }

      await delay(200);

      expect(counter.active()).toBe(0);

      await closeAll(instance.devMiddleware, server);
      await new Promise((resolve) => {
        earlier.devMiddleware.close(resolve);
      });
    });
  });

  describe("the client, under a <base href> on another origin", () => {
    const { self: previous } = globalThis;

    beforeEach(() => {
      globalThis.self = /** @type {EXPECTED_ANY} */ ({
        location: { origin: "http://localhost:8080" },
      });
    });

    afterEach(() => {
      globalThis.self = previous;
    });

    it("resolves a rooted path against the page's own origin", () => {
      expect(ownServerUrl("/__webpack_hmr?token=a")).toBe(
        "http://localhost:8080/__webpack_hmr?token=a",
      );
    });

    it("leaves every other url as it is", () => {
      for (const url of [
        "http://elsewhere.example/__webpack_hmr",
        "//elsewhere.example/__webpack_hmr",
        "/\\elsewhere.example/__webpack_hmr",
        "__webpack_hmr",
      ]) {
        expect(ownServerUrl(url)).toBe(url);
      }
    });

    it("leaves a rooted path as it is where the page has no origin", () => {
      globalThis.self = /** @type {EXPECTED_ANY} */ ({
        location: { origin: "null" },
      });

      expect(ownServerUrl("/__webpack_hmr")).toBe("/__webpack_hmr");
    });

    it("sends the overlay's token to the page's own origin", () => {
      expect(openEditorUrl("/__open-editor", "./app.js:1:7", "abc")).toBe(
        "http://localhost:8080/__open-editor?fileName=.%2Fapp.js%3A1%3A7&token=abc",
      );
    });
  });

  describe("bugs", () => {
    it("answers what it does not serve when mounted with no next", async () => {
      const instance = middleware(compilerFor("no-next"));
      // As the README mounts it for `attach`.
      const server = http.createServer(/** @type {EXPECTED_ANY} */ (instance));
      const port = await listen(server);

      await waitUntilValid(instance);

      expect(await fetchBody(port, "/missing.js")).toMatchObject({
        status: 404,
        length: "9",
        text: "Not Found",
      });
      expect(await fetchBody(port, "/missing.js", {}, "HEAD")).toMatchObject({
        status: 404,
        length: "9",
        text: "",
      });
      expect((await fetchBody(port, "/bundle.js")).status).toBe(200);
      expect(uncaught).toEqual([]);

      await closeAll(instance, server);
    });

    it("sends one byte for a one-byte file and for the range 0-0", async () => {
      const instance = middleware(compilerFor("one-byte"));
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const output = path.resolve(__dirname, "./outputs/hardening-one-byte");

      ofs.writeFileSync(path.join(output, "one.txt"), "x");
      ofs.writeFileSync(path.join(output, "empty.txt"), "");

      expect(await fetchBody(port, "/one.txt")).toMatchObject({
        status: 200,
        length: "1",
        text: "x",
      });
      expect(await fetchBody(port, "/empty.txt")).toMatchObject({
        status: 200,
        length: "0",
        text: "",
      });

      const range = await fetchBody(port, "/bundle.js", { range: "bytes=0-0" });

      expect(range).toMatchObject({ status: 206, length: "1" });
      expect(range.body.byteLength).toBe(1);

      await closeAll(instance, server);
    });
  });

  describe("review", () => {
    it("keeps the source of a stream modifyResponseData wraps", async () => {
      const instance = middleware(compilerFor("wrap"), {
        modifyResponseData: (req, res, data, byteLength) => ({
          data: /** @type {EXPECTED_ANY} */ (data).pipe(new PassThrough()),
          byteLength,
        }),
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const expected = instance.context.outputFileSystem.readFileSync(
        path.resolve(__dirname, "./outputs/hardening-wrap/bundle.js"),
      );
      const response = await fetchBody(port, "/bundle.js");

      expect(response.status).toBe(200);
      expect(response.body.equals(expected)).toBe(true);

      await closeAll(instance, server);
    });

    it("closes the stream when modifyResponseData throws", async () => {
      /** @type {EXPECTED_ANY} */
      let handed;
      const instance = middleware(compilerFor("modify-throws"), {
        modifyResponseData: (req, res, data, byteLength) => {
          // The asset, not the error page that answers the failure.
          if (Buffer.isBuffer(data)) {
            return { data, byteLength };
          }

          handed = data;

          throw new Error("hook failed");
        },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const response = await fetchBody(port, "/bundle.js");

      expect(response.status).toBe(500);
      expect(handed.destroyed).toBe(true);
      expect(uncaught).toEqual([]);

      await closeAll(instance, server);
    });

    it("cuts off a body that changed after its strong ETag was computed", async () => {
      const instance = middleware(compilerFor("etag-changed"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-etag-changed/bundle.js",
      );
      const before = ofs.readFileSync(file);
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        // A rebuild writes the file between the read for the tag and the
        // read for the body: same length, other bytes.
        if (opened === 2) {
          ofs.writeFileSync(file, Buffer.alloc(before.byteLength, 120));
        }

        return original.apply(ofs, args);
      };

      const response = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      // Never the new bytes as a whole response under the old tag: an error
      // when the change is found before anything was sent, otherwise a body
      // cut off short.
      expect(response.status === 500 || !response.complete).toBe(true);
      expect(response.body.equals(Buffer.alloc(before.byteLength, 120))).toBe(
        false,
      );

      await closeAll(instance, server);
    });

    it("falls back to the whole file on a stale If-Range without streams", async () => {
      const { createReadStream, ...withoutStreams } = fs;
      const instance = middleware(compilerFor("no-streams"), {
        outputFileSystem: /** @type {EXPECTED_ANY} */ (withoutStreams),
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const expected = fs.readFileSync(
        path.resolve(__dirname, "./outputs/hardening-no-streams/bundle.js"),
      );
      const whole = await fetchBody(port, "/bundle.js");
      const range = await fetchBody(port, "/bundle.js", {
        range: "bytes=1-2",
      });
      const stale = await fetchBody(port, "/bundle.js", {
        range: "bytes=1-2",
        "if-range": '"stale"',
      });

      expect(whole.status).toBe(200);
      expect(whole.body.equals(expected)).toBe(true);

      expect(range.status).toBe(206);
      expect(range.body.equals(expected.subarray(1, 3))).toBe(true);
      // The tag is the representation's, whatever part of it was sent.
      expect(range.headers.etag).toBe(whole.headers.etag);

      expect(stale.status).toBe(200);
      expect(stale.body.equals(expected)).toBe(true);
      expect(stale.headers["content-length"]).toBe(String(expected.byteLength));

      await closeAll(instance, server);
    });

    it("answers a failure of the stream modifyResponseData wrapped", async () => {
      const instance = middleware(compilerFor("wrap-changed"), {
        cache: { etag: "strong" },
        modifyResponseData: (req, res, data, byteLength) => ({
          data: Buffer.isBuffer(data)
            ? data
            : /** @type {EXPECTED_ANY} */ (data).pipe(new PassThrough()),
          byteLength,
        }),
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-wrap-changed/bundle.js",
      );
      const before = ofs.readFileSync(file);
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        if (opened === 2) {
          ofs.writeFileSync(file, Buffer.alloc(before.byteLength, 120));
        }

        return original.apply(ofs, args);
      };

      const response = await Promise.race([
        fetchBody(port, "/bundle.js"),
        delay(3000).then(() => "hung"),
      ]);

      ofs.createReadStream = original;

      expect(response).not.toBe("hung");

      const { status, complete } = /** @type {EXPECTED_ANY} */ (response);

      expect(status === 500 || !complete).toBe(true);

      await closeAll(instance, server);
    });

    it("computes a strong ETag once per version of a file", async () => {
      const instance = middleware(compilerFor("etag-cache"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-etag-cache/bundle.js",
      );
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        return original.apply(ofs, args);
      };

      const first = await fetchBody(port, "/bundle.js");
      const [second, third] = await Promise.all([
        fetchBody(port, "/bundle.js"),
        fetchBody(port, "/bundle.js"),
      ]);

      // One read for the tag, then one for each body.
      expect(opened).toBe(4);
      expect(second.headers.etag).toBe(first.headers.etag);
      expect(third.headers.etag).toBe(first.headers.etag);

      await delay(5);
      ofs.writeFileSync(file, "changed");

      const changed = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      expect(changed.text).toBe("changed");
      expect(changed.headers.etag).toBe(
        (await entityTag(Buffer.from("changed"))).hash,
      );
      expect(changed.headers.etag).not.toBe(first.headers.etag);

      await closeAll(instance, server);
    });

    it("does not keep a strong ETag for a file written while it was hashed", async () => {
      const instance = middleware(compilerFor("etag-race"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-etag-race/bundle.js",
      );
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        const stream = original.apply(ofs, args);

        // Written as the tag is read: its version is not the one stat'ed.
        if (++opened === 1) {
          ofs.utimesSync(file, new Date(), new Date(Date.now() + 60000));
        }

        return stream;
      };

      const raced = await fetchBody(port, "/bundle.js");
      const next = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      expect(raced.status).toBe(500);
      // The failed tag was not kept: computed again, from the new version.
      expect(next.status).toBe(200);
      expect(next.headers.etag).toBe(
        (await entityTag(ofs.readFileSync(file))).hash,
      );

      await closeAll(instance, server);
    });

    it("checks a body read whole against its strong ETag", async () => {
      const instance = middleware(compilerFor("etag-buffer"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const file = path.resolve(
        __dirname,
        "./outputs/hardening-etag-buffer/bundle.js",
      );
      const { createReadStream, readFileSync } = ofs;
      let reads = 0;

      ofs.createReadStream = undefined;
      ofs.readFileSync = (...args) => {
        const content = readFileSync.apply(ofs, args);

        // Written as the first request's tag is read, then between the second
        // request's tag and its body.
        // Fixed times a minute apart: two writes in one millisecond would
        // otherwise leave the file at the same version.
        if (++reads === 1 || reads === 3) {
          const modified = new Date(Date.now() + reads * 60000);

          ofs.utimesSync(file, modified, modified);
        }

        return content;
      };

      const tagged = await fetchBody(port, "/bundle.js");
      const sent = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = createReadStream;
      ofs.readFileSync = readFileSync;

      expect(tagged.status).toBe(500);
      expect(sent.status).toBe(500);
      expect(reads).toBe(3);

      await closeAll(instance, server);
    });

    it("tells file versions apart by mtime where there is no mtimeMs", async () => {
      const instance = middleware(compilerFor("etag-mtime"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const original = ofs.stat;

      ofs.stat = (filename, callback) =>
        original.call(ofs, filename, (error, stats) => {
          if (stats) {
            Object.defineProperty(stats, "mtimeMs", { value: undefined });
          }

          callback(error, stats);
        });

      const first = await fetchBody(port, "/bundle.js");
      const second = await fetchBody(port, "/bundle.js");

      ofs.stat = original;

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.complete).toBe(true);
      expect(second.headers.etag).toBe(first.headers.etag);

      await closeAll(instance, server);
    });

    it("drops cached strong ETags with every build", async () => {
      const instance = middleware(compilerFor("etag-build"), {
        cache: { etag: "strong" },
      });
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;

      // Not read whole into the body cache, so the body is streamed.
      ofs.readFile = undefined;
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        return original.apply(ofs, args);
      };

      await fetchBody(port, "/bundle.js");
      await fetchBody(port, "/bundle.js");

      // One read for the tag, then one for each body.
      expect(opened).toBe(3);

      instance.invalidate();
      await waitUntilValid(instance);

      const rebuilt = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      // The tag is read again after the build.
      expect(opened).toBe(5);
      expect(rebuilt.status).toBe(200);

      await closeAll(instance, server);
    });
  });
});
