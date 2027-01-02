import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";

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

const WS_HANDSHAKE =
  "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

/**
 * @param {string} name output folder
 * @param {import("webpack").Configuration=} extra configuration on top of the fixture's
 * @returns {import("webpack").Compiler} compiler
 */
function compilerFor(name, extra = {}) {
  return getCompiler({
    ...webpackConfig,
    // Over the size up to which files are read whole: these tests are about
    // what happens to the stream a bigger file is sent as.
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
 * @returns {{ console: Record<string, unknown>, active: () => number }} logger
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
 * @param {import("node:http").Server} server server
 * @returns {Promise<number>} port
 */
function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/**
 * @param {import("../src/middleware").API} instance middleware
 * @returns {Promise<void>} resolved once the first build is done
 */
function waitUntilValid(instance) {
  return new Promise((resolve) => {
    instance.waitUntilValid(() => resolve());
  });
}

/**
 * @param {import("../src/middleware").API} instance middleware
 * @param {import("node:http").Server} server server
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
 * @returns {Promise<{ status: number, headers: Record<string, unknown>, length: string | undefined, body: Buffer, text: string, complete: boolean }>} response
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

/**
 * @param {Awaited<ReturnType<typeof fetchBody>>} response response
 * @returns {{ status: number, length: string | undefined, text: string }} what most of the cases look at
 */
const summary = ({ status, length, text }) => ({ status, length, text });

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

      // eslint-disable-next-line node-test/no-sleep-in-test -- how long the server has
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

      assert.strictEqual(closedByServer, true);
      assert.deepStrictEqual(uncaught, []);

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

      assert.strictEqual(answer, "HTTP/1.1 418 I'm a teapot");

      await closeAll(instance, server);
    });
  });

  describe("serving assets", () => {
    /**
     * A server for a small file, up to the size that is read whole.
     * @param {string} name output folder
     * @param {import("../src/middleware").Options=} options middleware options
     * @returns {Promise<Record<string, unknown>>} instance, server, port, file system and the file's content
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

      assert.strictEqual(streamed, 0);
      assert.strictEqual(whole.status, 200);
      assert.strictEqual(whole.body.equals(content), true);
      assert.strictEqual(
        Number(whole.headers["content-length"]),
        content.length,
      );
      assert.strictEqual(part.status, 206);
      assert.strictEqual(part.text, "small");
      assert.strictEqual(
        part.headers["content-range"],
        `bytes 6-10/${content.length}`,
      );

      await closeAll(instance, server);
    });

    it("hands modifyResponseData a small file as a buffer", async () => {
      /** @type {Record<string, unknown>} */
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

      assert.strictEqual(status, 200);
      assert.strictEqual(Buffer.isBuffer(handed), true);
      assert.strictEqual(body.equals(content), true);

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

      assert.strictEqual(whole.status, 500);
      assert.strictEqual(part.status, 500);

      await closeAll(instance, server);
    });

    it("answers a failed read of a small file with a 500", async () => {
      const { instance, server, port, ofs } =
        await smallFileServer("small-error");
      const { readFile } = ofs;

      ofs.readFile = (file, callback) => callback(new Error("read failed"));

      const { status } = await fetchBody(port, "/small.js");

      ofs.readFile = readFile;

      assert.strictEqual(status, 500);

      await closeAll(instance, server);
    });

    it("opens no file for a HEAD request", async () => {
      const instance = middleware(compilerFor("head"));
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const original = ofs.createReadStream;
      /** @type {Record<string, unknown>[]} */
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

      assert.strictEqual(status, 200);
      assert.strictEqual(
        Number(headers["content-length"]),
        ofs.statSync(
          path.resolve(__dirname, "./outputs/hardening-head/bundle.js"),
        ).size,
      );
      assert.strictEqual(streams.length, 0);

      await closeAll(instance, server);
    });

    it("reports a read failure for a HEAD request on a file system without streams", async () => {
      const instance = middleware(compilerFor("head-no-stream"));
      const server = http.createServer((req, res) => instance(req, res));
      const port = await listen(server);

      await waitUntilValid(instance);

      const ofs = instance.context.outputFileSystem;
      const { createReadStream, readFileSync } = ofs;

      ofs.createReadStream = undefined;
      ofs.readFileSync = () => {
        throw new Error("read failed");
      };

      const { status } = await fetchBody(port, "/bundle.js", {}, "HEAD");

      ofs.createReadStream = createReadStream;
      ofs.readFileSync = readFileSync;

      assert.strictEqual(status, 500);

      await closeAll(instance, server);
    });

    it("closes a stream modifyResponseData replaced", async () => {
      /** @type {Record<string, unknown>} */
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

      assert.strictEqual(text, "replaced");
      assert.strictEqual(replaced.destroyed, true);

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

      assert.strictEqual(status, 500);
      assert.deepStrictEqual(uncaught, []);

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

      assert.strictEqual(body.equals(expected), true);
      assert.strictEqual(headers.etag, (await entityTag(expected)).hash);
      // Once for the tag, once for the body.
      assert.strictEqual(opened, 2);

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
        assert.strictEqual(openDescriptors(), 0);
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

      assert.strictEqual(counter.active(), 1);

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

      assert.strictEqual(counter.active(), 0);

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

        assert.strictEqual(stream.hasClients(), false);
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
     * @returns {Record<string, unknown>} request
     */
    const request = (encrypted, origin) => ({
      socket: { encrypted },
      headers: { host: "127.0.0.2", origin },
    });

    it("is not the other scheme on the same host", () => {
      assert.strictEqual(
        isUpgradeAllowed(grant, request(true, "http://127.0.0.2")),
        false,
      );
      assert.strictEqual(
        isUpgradeAllowed(grant, request(false, "ftp://127.0.0.2")),
        false,
      );
    });

    it("is the scheme the request arrived on", () => {
      assert.strictEqual(
        isUpgradeAllowed(grant, request(true, "https://127.0.0.2")),
        true,
      );
      assert.strictEqual(
        isUpgradeAllowed(grant, request(false, "http://127.0.0.2")),
        true,
      );
      // Through a proxy that terminates TLS.
      assert.strictEqual(
        isUpgradeAllowed(grant, request(false, "https://127.0.0.2")),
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

      assert.strictEqual(answer, "HTTP/1.1 404 Not Found");
      assert.deepStrictEqual(uncaught, []);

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
      /** @type {Record<string, unknown>[]} */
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

      assert.deepStrictEqual(origins, ["http://elsewhere.example"]);
      assert.ok(!text.includes("sync"));
      assert.strictEqual(counter.active(), 0);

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

      assert.strictEqual(counter.active(), 0);

      await closeAll(instance.devMiddleware, server);
      await new Promise((resolve) => {
        earlier.devMiddleware.close(resolve);
      });
    });
  });

  describe("the client, under a <base href> on another origin", () => {
    const { self: previous } = globalThis;

    beforeEach(() => {
      globalThis.self = {
        location: { origin: "http://localhost:8080" },
      };
    });

    afterEach(() => {
      globalThis.self = previous;
    });

    it("resolves a rooted path against the page's own origin", () => {
      assert.strictEqual(
        ownServerUrl("/__webpack_hmr?token=a"),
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
        assert.strictEqual(ownServerUrl(url), url);
      }
    });

    it("leaves a rooted path as it is where the page has no origin", () => {
      globalThis.self = {
        location: { origin: "null" },
      };

      assert.strictEqual(ownServerUrl("/__webpack_hmr"), "/__webpack_hmr");
    });

    it("sends the overlay's token to the page's own origin", () => {
      assert.strictEqual(
        openEditorUrl("/__open-editor", "./app.js:1:7", "abc"),
        "http://localhost:8080/__open-editor?fileName=.%2Fapp.js%3A1%3A7&token=abc",
      );
    });
  });

  describe("bugs", () => {
    it("answers what it does not serve when mounted with no next", async () => {
      const instance = middleware(compilerFor("no-next"));
      // As the README mounts it for `attach`.
      const server = http.createServer(instance);
      const port = await listen(server);

      await waitUntilValid(instance);

      assert.deepStrictEqual(summary(await fetchBody(port, "/missing.js")), {
        status: 404,
        length: "9",
        text: "Not Found",
      });
      assert.deepStrictEqual(
        summary(await fetchBody(port, "/missing.js", {}, "HEAD")),
        {
          status: 404,
          length: "9",
          text: "",
        },
      );
      assert.strictEqual((await fetchBody(port, "/bundle.js")).status, 200);
      assert.deepStrictEqual(uncaught, []);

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

      assert.deepStrictEqual(summary(await fetchBody(port, "/one.txt")), {
        status: 200,
        length: "1",
        text: "x",
      });
      assert.deepStrictEqual(summary(await fetchBody(port, "/empty.txt")), {
        status: 200,
        length: "0",
        text: "",
      });

      const range = await fetchBody(port, "/bundle.js", { range: "bytes=0-0" });

      assert.strictEqual(range.status, 206);
      assert.strictEqual(range.length, "1");
      assert.strictEqual(range.body.byteLength, 1);

      await closeAll(instance, server);
    });
  });

  describe("review", () => {
    it("keeps the source of a stream modifyResponseData wraps", async () => {
      const instance = middleware(compilerFor("wrap"), {
        modifyResponseData: (req, res, data, byteLength) => ({
          data: data.pipe(new PassThrough()),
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

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body.equals(expected), true);

      await closeAll(instance, server);
    });

    it("closes the stream when modifyResponseData throws", async () => {
      /** @type {Record<string, unknown>} */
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

      assert.strictEqual(response.status, 500);
      assert.strictEqual(handed.destroyed, true);
      assert.deepStrictEqual(uncaught, []);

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
      assert.strictEqual(response.status === 500 || !response.complete, true);
      assert.strictEqual(
        response.body.equals(Buffer.alloc(before.byteLength, 120)),
        false,
      );

      await closeAll(instance, server);
    });

    it("falls back to the whole file on a stale If-Range without streams", async () => {
      const { createReadStream, ...withoutStreams } = fs;
      const instance = middleware(compilerFor("no-streams"), {
        outputFileSystem: withoutStreams,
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

      assert.strictEqual(whole.status, 200);
      assert.strictEqual(whole.body.equals(expected), true);

      assert.strictEqual(range.status, 206);
      assert.strictEqual(range.body.equals(expected.subarray(1, 3)), true);
      // The tag is the representation's, whatever part of it was sent.
      assert.strictEqual(range.headers.etag, whole.headers.etag);

      assert.strictEqual(stale.status, 200);
      assert.strictEqual(stale.body.equals(expected), true);
      assert.strictEqual(
        stale.headers["content-length"],
        String(expected.byteLength),
      );

      await closeAll(instance, server);
    });

    it("answers a failure of the stream modifyResponseData wrapped", async () => {
      const instance = middleware(compilerFor("wrap-changed"), {
        cache: { etag: "strong" },
        modifyResponseData: (req, res, data, byteLength) => ({
          data: Buffer.isBuffer(data) ? data : data.pipe(new PassThrough()),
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

      assert.notStrictEqual(response, "hung");

      const { status, complete } = response;

      assert.strictEqual(status === 500 || !complete, true);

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
      assert.strictEqual(opened, 4);
      assert.strictEqual(second.headers.etag, first.headers.etag);
      assert.strictEqual(third.headers.etag, first.headers.etag);

      await delay(5);
      ofs.writeFileSync(file, "changed");

      const changed = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      assert.strictEqual(changed.text, "changed");
      assert.strictEqual(
        changed.headers.etag,
        (await entityTag(Buffer.from("changed"))).hash,
      );
      assert.notStrictEqual(changed.headers.etag, first.headers.etag);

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

      assert.strictEqual(raced.status, 500);
      // The failed tag was not kept: computed again, from the new version.
      assert.strictEqual(next.status, 200);
      assert.strictEqual(
        next.headers.etag,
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

      assert.strictEqual(tagged.status, 500);
      assert.strictEqual(sent.status, 500);
      assert.strictEqual(reads, 3);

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

      assert.strictEqual(first.status, 200);
      assert.strictEqual(second.status, 200);
      assert.strictEqual(first.complete, true);
      assert.strictEqual(second.headers.etag, first.headers.etag);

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
      const original = ofs.createReadStream;
      let opened = 0;

      ofs.createReadStream = (...args) => {
        opened++;

        return original.apply(ofs, args);
      };

      await fetchBody(port, "/bundle.js");
      await fetchBody(port, "/bundle.js");

      // One read for the tag, then one for each body.
      assert.strictEqual(opened, 3);

      instance.invalidate();
      await waitUntilValid(instance);

      const rebuilt = await fetchBody(port, "/bundle.js");

      ofs.createReadStream = original;

      // The tag is read again after the build.
      assert.strictEqual(opened, 5);
      assert.strictEqual(rebuilt.status, 200);

      await closeAll(instance, server);
    });
  });
});
