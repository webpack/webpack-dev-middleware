import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from "node:test";

import Hapi from "@hapi/hapi";
import { serve } from "@hono/node-server";
import connect from "connect";
import express from "express";
import expressOld from "express-4";
import fastify from "fastify";
import finalhandler from "finalhandler";
import { Hono } from "hono";
import koa from "koa";
import memfs, { Volume, createFsFromVolume } from "memfs";
import mime from "mime-types";
import router from "router";
import request from "supertest";

import { Stats } from "webpack";

import middleware from "../src";
import { CORS_LOCAL_ORIGINS } from "../src/utils";

import webpackMultiConfig from "./fixtures/webpack.array.config";
import webpackMultiDevServerFalseConfig from "./fixtures/webpack.array.dev-server-false";
import webpackMultiWatchOptionsConfig from "./fixtures/webpack.array.watch-options.config";
import webpackClientServerConfig from "./fixtures/webpack.client.server.config";
import webpackConfig from "./fixtures/webpack.config";
import webpackConfigImmutable from "./fixtures/webpack.immutable.config";
import webpackPublicPathConfig from "./fixtures/webpack.public-path.config";
import webpackQueryStringConfig from "./fixtures/webpack.querystring.config";
import webpackWarningConfig from "./fixtures/webpack.warning.config";
import webpackWatchOptionsConfig from "./fixtures/webpack.watch-options.config";
import getCompiler from "./helpers/getCompiler";

import getCompilerHooks from "./helpers/getCompilerHooks";

import { readSseEvents, readSseHandshake, waitUntilValid } from "./helpers/sse";

// Suppress unnecessary stats output
// Not a mock, which would keep every call, and the compiler of its stack
globalThis.console.log = () => {};

async function startServer(name, app) {
  return new Promise((resolve, reject) => {
    if (name === "router") {
      const server = require("node:http").createServer((req, res) => {
        app(req, res, finalhandler(req, res));
      });

      server.listen({ port: 3000 }, (error) => {
        if (error) {
          return reject(error);
        }

        return resolve(server);
      });
    } else if (name === "hono") {
      const server = serve(app, () => resolve(server));
    } else {
      const server = app.listen({ port: 3000 }, (error) => {
        if (error) {
          return reject(error);
        }

        return resolve(server);
      });
    }
  });
}

async function frameworkFactory(
  name,
  framework,
  compiler,
  devMiddlewareOptions,
  options = {},
) {
  switch (name) {
    case "hapi": {
      const server = framework.server();
      const hapiPlugin = {
        plugin: middleware.hapiWrapper(),
        options: {
          compiler,
          ...devMiddlewareOptions,
        },
      };

      const middlewares =
        typeof options.setupMiddlewares === "function"
          ? options.setupMiddlewares([hapiPlugin])
          : [hapiPlugin];

      await Promise.all(
        middlewares.map((item) => {
          const { plugin, options } = item;

          return server.register({
            plugin,
            options,
          });
        }),
      );

      await server.start();

      const req = request(server.listener);

      return [server, req, server.webpackDevMiddleware];
    }
    case "koa": {
      // eslint-disable-next-line new-cap
      const app = new framework();
      const koaMiddleware = middleware.koaWrapper(
        compiler,
        devMiddlewareOptions,
      );
      const middlewares =
        typeof options.setupMiddlewares === "function"
          ? options.setupMiddlewares([koaMiddleware])
          : [koaMiddleware];

      for (const item of middlewares) {
        if (item.route) {
          app.use(item.route, item.fn);
        } else {
          app.use(item);
        }
      }

      const server = await startServer(name, app);
      const req = request(server);

      return [server, req, koaMiddleware.devMiddleware];
    }
    case "hono": {
      // eslint-disable-next-line new-cap
      const app = new framework();
      const server = await startServer(name, app);
      const req = request(server);
      const instance = middleware.honoWrapper(compiler, devMiddlewareOptions);
      const middlewares =
        typeof options.setupMiddlewares === "function"
          ? options.setupMiddlewares([instance])
          : [instance];

      for (const item of middlewares) {
        if (item.route) {
          app.use(item.route, item.fn);
        } else {
          app.use(item);
        }
      }
      return [server, req, instance.devMiddleware];
    }
    default: {
      const isFastify = name === "fastify";
      const isRouter = name === "router";
      const app = framework();

      if (isFastify) {
        await app.register(require("@fastify/express"));
      }

      const instance = middleware(compiler, devMiddlewareOptions);
      const middlewares =
        typeof options.setupMiddlewares === "function"
          ? options.setupMiddlewares([instance])
          : [instance];

      for (const item of middlewares) {
        if (item.route) {
          app.use(item.route, item.fn);
        } else {
          app.use(item);
        }
      }

      if (isFastify) {
        await app.ready();
      }

      const server = await startServer(name, app);
      const req = isFastify
        ? request(app.server)
        : request(isRouter ? server : app);

      return [isFastify ? app.server : server, req, instance];
    }
  }
}

async function closeServer(server) {
  // hapi
  if (typeof server.stop === "function") {
    return server.stop();
  }

  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);

        return;
      }

      resolve();
    });
  });
}

async function close(server, instance) {
  return Promise.resolve()
    .then(() => {
      if (!instance.context.watching.closed) {
        return new Promise((resolve, reject) => {
          instance.close((err) => {
            if (err) {
              reject(err);
              return;
            }

            resolve();
          });
        });
      }
    })
    .then(() => {
      if (server) {
        return closeServer(server);
      }
    });
}

function get404ContentTypeHeader(name) {
  switch (name) {
    case "koa":
      return "text/plain; charset=utf-8";
    case "hapi":
      return "application/json; charset=utf-8";
    case "fastify":
      return "application/json; charset=utf-8";
    case "hono":
      return "text/plain; charset=UTF-8";
    default:
      return "text/html; charset=utf-8";
  }
}

// A malformed percent-encoding never reaches the middleware: fastify's router
// rejects it as `FST_ERR_BAD_URL`, while every other framework routes it to
// its own not-found path.
function getMalformedUrlResponse(name) {
  return name === "fastify"
    ? { code: 400, contentType: "application/json" }
    : { code: 404, contentType: get404ContentTypeHeader(name) };
}

function getContentTypeHeader(name, ext = "js") {
  return mime.contentType(ext);
}

/**
 * Read a response's body as bytes, whatever its type: superagent would take a
 * `multipart/*` one for a form.
 * @param {import("supertest").Test} request request
 * @returns {import("supertest").Test} the request, buffering its body
 */
function rawBody(request) {
  return request.buffer(true).parse(
    /**
     * @param {import("node:http").IncomingMessage} res response
     * @param {(error: Error | null, body: Buffer) => void} callback receives the body
     */
    (res, callback) => {
      const chunks = [];

      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => callback(null, Buffer.concat(chunks)));
    },
  );
}

/**
 * Split a `multipart/byteranges` body into its parts.
 * @param {Buffer} body body
 * @param {string} contentType the response's `Content-Type`
 * @returns {{ headers: Record<string, string>, body: string }[]} its parts
 */
function parseByteranges(body, contentType) {
  const [, boundary] = /boundary=([^;]+)/.exec(contentType);
  const text = body.toString("latin1");

  assert.strictEqual(text.endsWith(`\r\n--${boundary}--\r\n`), true);

  const parts = [];

  for (const part of text
    .slice(0, text.lastIndexOf(`\r\n--${boundary}--`))
    .split(new RegExp(`(?:^|\r\n)--${boundary}\r\n`))
    .slice(1)) {
    const separator = part.indexOf("\r\n\r\n");
    const headers = {};

    for (const line of part.slice(0, separator).split("\r\n")) {
      const colon = line.indexOf(":");

      headers[line.slice(0, colon).toLowerCase()] = line
        .slice(colon + 1)
        .trim();
    }

    parts.push({ headers, body: part.slice(separator + 4) });
  }

  return parts;
}

function applyTestMiddleware(name, middlewares) {
  if (name === "hapi") {
    middlewares.push({
      plugin: {
        name: "myPlugin",
        version: "1.0.0",
        register(innerServer) {
          innerServer.route({
            method: "GET",
            path: "/file.jpg",
            handler() {
              return "welcome";
            },
          });
        },
      },
    });
  } else if (name === "koa") {
    middlewares.push(async (ctx, next) => {
      if (ctx.request.url === "/file.jpg") {
        ctx.set("Content-Type", "text/html");

        ctx.body = "welcome";
      }

      await next();
    });
  } else if (name === "hono") {
    middlewares.push(async (c, next) => {
      if (c.req.url.endsWith("/file.jpg")) {
        c.header("Content-Type", "text/html");
        c.status(200);

        return c.body("welcome");
      }

      await next();
    });
  } else {
    middlewares.push({
      route: "/file.jpg",
      fn: (req, res) => {
        // Express API
        if (res.send) {
          res.send("welcome");
        }
        // Connect API
        else {
          res.setHeader("Content-Type", "text/html");
          res.end("welcome");
        }
      },
    });
  }

  return middlewares;
}

function parseHttpDate(date) {
  const timestamp = date && Date.parse(date);

  // istanbul ignore next: guard against date.js Date.parse patching
  return typeof timestamp === "number" ? timestamp : Number.NaN;
}

describe("watching reuse", () => {
  it("reuses an already active Watching", (t, done) => {
    const compiler = getCompiler(webpackConfig);
    const watching = compiler.watch({}, () => {});
    const instance = middleware(compiler);

    assert.strictEqual(instance.context.watching, watching);

    instance.close(done);
  });

  it("reuses an already active MultiWatching", (t, done) => {
    const compiler = getCompiler(webpackMultiConfig);
    const watching = compiler.watch({}, () => {});
    const instance = middleware(compiler);

    assert.strictEqual(instance.context.watching, watching);
    assert.strictEqual(compiler.watching, watching);

    instance.close(done);
  });
});

for (const [name, framework] of [
  ["connect", connect],
  ["express", express],
  ["express-v4", expressOld],
  ["router", router],
  ["fastify", fastify],
  ["koa", koa],
  ["hapi", Hapi],
  ["hono", Hono],
]) {
  describe(`${name} framework:`, () => {
    describe("middleware", () => {
      let instance;
      let server;
      let req;

      describe("API", () => {
        let compiler;

        describe("constructor", () => {
          describe("should accept compiler", () => {
            beforeEach(async () => {
              compiler = getCompiler(webpackConfig);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              const doneSpy = mock.method(
                getCompilerHooks(compiler).done[0],
                "fn",
              );

              instance.waitUntilValid(() => {
                instance.close();

                assert.strictEqual(compiler.running, false);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                done();
              });
            });
          });

          describe("should accept compiler in watch mode", () => {
            beforeEach(async () => {
              compiler = getCompiler({ ...webpackConfig, watch: true });

              instance = middleware(compiler);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              const doneSpy = mock.method(
                getCompilerHooks(compiler).done[0],
                "fn",
              );

              instance.waitUntilValid(() => {
                instance.close();

                assert.strictEqual(compiler.running, false);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                done();
              });
            });
          });
        });

        describe("waitUntilValid method", () => {
          beforeEach(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it("should work without callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );

            instance.waitUntilValid();

            const intervalId = setInterval(() => {
              if (instance.context.state) {
                assert.strictEqual(compiler.running, true);
                assert.strictEqual(instance.context.state, true);
                assert.strictEqual(doneSpy.mock.callCount(), 1);
                assert.ok(doneSpy.mock.calls[0].arguments[0] instanceof Stats);

                doneSpy.mock.restore();

                clearInterval(intervalId);

                done();
              }
            }, 0);
          });

          it("should work with callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );
            let callbackCounter = 0;

            instance.waitUntilValid(() => {
              callbackCounter += 1;
            });

            const intervalId = setInterval(() => {
              if (instance.context.state) {
                assert.strictEqual(compiler.running, true);
                assert.strictEqual(instance.context.state, true);
                assert.strictEqual(callbackCounter, 1);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                clearInterval(intervalId);

                done();
              }
            }, 0);
          });

          it("should run callback immediately when state already valid", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );
            let callbackCounter = 0;
            let validToCheck = false;

            instance.waitUntilValid(() => {
              callbackCounter += 1;

              instance.waitUntilValid(() => {
                validToCheck = true;
                callbackCounter += 1;
              });
            });

            const intervalId = setInterval(() => {
              if (instance.context.state && validToCheck) {
                assert.strictEqual(compiler.running, true);
                assert.strictEqual(instance.context.state, true);
                assert.strictEqual(callbackCounter, 2);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                clearInterval(intervalId);

                done();
              }
            }, 0);
          });
        });

        describe("invalidate method", () => {
          beforeEach(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it("should work without callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );

            instance.invalidate();

            const intervalId = setInterval(() => {
              if (instance.context.state) {
                assert.strictEqual(compiler.running, true);
                assert.strictEqual(instance.context.state, true);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                clearInterval(intervalId);

                done();
              }
            }, 0);
          });

          it("should work with callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );
            let callbackCounter = 0;

            instance.invalidate(() => {
              callbackCounter += 1;
            });

            const intervalId = setInterval(() => {
              if (instance.context.state) {
                assert.strictEqual(compiler.running, true);
                assert.strictEqual(instance.context.state, true);
                assert.strictEqual(callbackCounter, 1);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                clearInterval(intervalId);

                done();
              }
            }, 0);
          });
        });

        describe("getFilenameFromUrl method", () => {
          describe("should work", () => {
            beforeEach(async () => {
              compiler = getCompiler(webpackConfig);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              instance.waitUntilValid(() => {
                Promise.all([
                  instance.getFilenameFromUrl("/bundle.js"),
                  instance.getFilenameFromUrl("/"),
                  instance.getFilenameFromUrl("/index.html"),
                  instance.getFilenameFromUrl("/svg.svg"),
                  instance.getFilenameFromUrl("/unknown.unknown"),
                  instance.getFilenameFromUrl("/unknown/unknown.unknown"),
                ])
                  .then(([bundle, root, index, svg, unknown1, unknown2]) => {
                    assert.strictEqual(
                      bundle.filename,
                      path.join(webpackConfig.output.path, "/bundle.js"),
                    );
                    assert.strictEqual(
                      root.filename,
                      path.join(webpackConfig.output.path, "/index.html"),
                    );
                    assert.strictEqual(
                      index.filename,
                      path.join(webpackConfig.output.path, "/index.html"),
                    );
                    assert.strictEqual(
                      svg.filename,
                      path.join(webpackConfig.output.path, "/svg.svg"),
                    );
                    assert.strictEqual(unknown1, undefined);
                    assert.strictEqual(unknown2, undefined);

                    done();
                  })
                  .catch(done);
              });
            });
          });

          describe('should work when the "index" option disabled', () => {
            beforeEach(async () => {
              compiler = getCompiler(webpackConfig);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
                {
                  index: false,
                },
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              instance.waitUntilValid(() => {
                Promise.all([
                  instance.getFilenameFromUrl("/bundle.js"),
                  instance.getFilenameFromUrl("/"),
                  instance.getFilenameFromUrl("/index.html"),
                  instance.getFilenameFromUrl("/svg.svg"),
                  instance.getFilenameFromUrl("/unknown.unknown"),
                  instance.getFilenameFromUrl("/unknown/unknown.unknown"),
                ])
                  .then(([bundle, root, index, svg, unknown1, unknown2]) => {
                    assert.strictEqual(
                      bundle.filename,
                      path.join(webpackConfig.output.path, "/bundle.js"),
                    );

                    assert.strictEqual(root, undefined);

                    assert.strictEqual(
                      index.filename,
                      path.join(webpackConfig.output.path, "/index.html"),
                    );
                    assert.strictEqual(
                      svg.filename,
                      path.join(webpackConfig.output.path, "/svg.svg"),
                    );

                    assert.strictEqual(unknown1, undefined);
                    assert.strictEqual(unknown2, undefined);

                    done();
                  })
                  .catch(done);
              });
            });
          });

          describe('should work with the "publicPath"', () => {
            beforeEach(async () => {
              compiler = getCompiler(webpackPublicPathConfig);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              instance.waitUntilValid(() => {
                Promise.all([
                  instance.getFilenameFromUrl("/public/path/bundle.js"),
                  instance.getFilenameFromUrl("/public/path/"),
                  instance.getFilenameFromUrl("/public/path/index.html"),
                  instance.getFilenameFromUrl("/public/path/svg.svg"),
                  instance.getFilenameFromUrl("/"),
                  instance.getFilenameFromUrl("/unknown.unknown"),
                  instance.getFilenameFromUrl("/unknown/unknown.unknown"),
                ])
                  .then(
                    ([bundle, root, index, svg, home, unknown1, unknown2]) => {
                      assert.strictEqual(
                        bundle.filename,
                        path.join(
                          webpackPublicPathConfig.output.path,
                          "/bundle.js",
                        ),
                      );
                      assert.strictEqual(
                        root.filename,
                        path.join(
                          webpackPublicPathConfig.output.path,
                          "/index.html",
                        ),
                      );
                      assert.strictEqual(
                        index.filename,
                        path.join(
                          webpackPublicPathConfig.output.path,
                          "/index.html",
                        ),
                      );
                      assert.strictEqual(
                        svg.filename,
                        path.join(
                          webpackPublicPathConfig.output.path,
                          "/svg.svg",
                        ),
                      );

                      assert.strictEqual(home, undefined);
                      assert.strictEqual(unknown1, undefined);
                      assert.strictEqual(unknown2, undefined);

                      done();
                    },
                  )
                  .catch(done);
              });
            });
          });

          describe("should work in multi compiler mode", () => {
            beforeEach(async () => {
              compiler = getCompiler(webpackMultiConfig);

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
              );
            });

            afterEach(async () => {
              await close(server, instance);
            });

            it("should work", (t, done) => {
              instance.waitUntilValid(() => {
                Promise.all([
                  instance.getFilenameFromUrl("/static-one/bundle.js"),
                  instance.getFilenameFromUrl("/static-one/"),
                  instance.getFilenameFromUrl("/static-one/index.html"),
                  instance.getFilenameFromUrl("/static-one/svg.svg"),
                  instance.getFilenameFromUrl("/static-one/unknown.unknown"),
                  instance.getFilenameFromUrl(
                    "/static-one/unknown/unknown.unknown",
                  ),
                  instance.getFilenameFromUrl("/static-two/bundle.js"),
                  instance.getFilenameFromUrl("/static-two/unknown.unknown"),
                  instance.getFilenameFromUrl(
                    "/static-two/unknown/unknown.unknown",
                  ),
                  instance.getFilenameFromUrl("/"),
                ])
                  .then(
                    ([
                      s1Bundle,
                      s1Root,
                      s1Index,
                      s1Svg,
                      s1Unk1,
                      s1Unk2,
                      s2Bundle,
                      s2Unk1,
                      s2Unk2,
                      root,
                    ]) => {
                      // Static One
                      assert.strictEqual(
                        s1Bundle.filename,
                        path.join(
                          webpackMultiConfig[0].output.path,
                          "/bundle.js",
                        ),
                      );
                      assert.strictEqual(
                        s1Root.filename,
                        path.join(
                          webpackMultiConfig[0].output.path,
                          "/index.html",
                        ),
                      );
                      assert.strictEqual(
                        s1Index.filename,
                        path.join(
                          webpackMultiConfig[0].output.path,
                          "/index.html",
                        ),
                      );
                      assert.strictEqual(
                        s1Svg.filename,
                        path.join(
                          webpackMultiConfig[0].output.path,
                          "/svg.svg",
                        ),
                      );
                      assert.strictEqual(s1Unk1, undefined);
                      assert.strictEqual(s1Unk2, undefined);

                      // Static Two
                      assert.strictEqual(
                        s2Bundle.filename,
                        path.join(
                          webpackMultiConfig[1].output.path,
                          "/bundle.js",
                        ),
                      );
                      assert.strictEqual(s2Unk1, undefined);
                      assert.strictEqual(s2Unk2, undefined);

                      // General
                      assert.strictEqual(root, undefined);

                      done();
                    },
                  )
                  .catch(done);
              });
            });
          });
        });

        describe("close method", () => {
          beforeEach(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it("should work without callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );

            instance.waitUntilValid(() => {
              instance.close();

              assert.strictEqual(compiler.running, false);
              assert.strictEqual(doneSpy.mock.callCount(), 1);

              doneSpy.mock.restore();

              done();
            });
          });

          it("should work with callback", (t, done) => {
            const doneSpy = mock.method(
              getCompilerHooks(compiler).done[0],
              "fn",
            );

            instance.waitUntilValid(() => {
              instance.close(() => {
                assert.strictEqual(compiler.running, false);
                assert.strictEqual(doneSpy.mock.callCount(), 1);

                doneSpy.mock.restore();

                done();
              });
            });
          });
        });

        describe("context property", () => {
          beforeEach(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it("should contain public properties", (t, done) => {
            assert.notStrictEqual(instance.context.state, undefined);
            assert.notStrictEqual(instance.context.options, undefined);
            assert.notStrictEqual(instance.context.compiler, undefined);
            assert.notStrictEqual(instance.context.watching, undefined);
            assert.notStrictEqual(instance.context.outputFileSystem, undefined);

            // the compilation needs to finish, as it will still be running
            // after the test is done if not finished, potentially impacting other tests
            compiler.hooks.done.tap("wdm-test", () => {
              done();
            });
          });
        });
      });

      describe("basic", () => {
        describe("should work", () => {
          let compiler;
          let codeContent;

          const outputPath = path.resolve(__dirname, "./outputs/basic-test");

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });
            compiler.hooks.afterCompile.tap("wdm-test", (params) => {
              codeContent = params.assets["bundle.js"].source();
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image image.svg"),
              "svg image",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "byte-length.html"),
              "\u00BD + \u00BC = \u00BE",
            );
            instance.context.outputFileSystem.mkdirSync(
              path.resolve(outputPath, "directory/nested-directory"),
              { recursive: true },
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "directory/nested-directory/index.html"),
              "My Index.",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(
                outputPath,
                "throw-an-exception-on-readFileSync.txt",
              ),
              "exception",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "unknown"),
              "unknown",
            );

            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "empty-file.txt"),
              "",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should not find the bundle file on disk", async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(
              fs.existsSync(path.resolve(outputPath, "bundle.js")),
              false,
            );
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              String(Buffer.byteLength(codeContent)),
            );
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.deepStrictEqual(response.text, codeContent);
          });

          it('should return the "200" code for the "HEAD" request to the bundle file', async () => {
            const response = await req.head("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              String(Buffer.byteLength(codeContent)),
            );
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, undefined);
          });

          it('should return the "404" code for the "POST" request to the bundle file', async () => {
            const response = await req.post("/bundle.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return the "200" code for the "GET" request to the "image.svg" file', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image.svg"),
            );

            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
          });

          it('should return the "200" code for the "GET" request to the "image.svg" file with "/../"', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image.svg"),
            );

            const response = await req.get("/public/../image.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
          });

          it('should return the "200" code for the "GET" request to the "image.svg" file with "/../../../"', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image.svg"),
            );

            const response = await req.get(
              "/public/assets/images/../../../image.svg",
            );

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
          });

          it('should return the "200" code for the "GET" request to the directory', async () => {
            const fileData = fs.readFileSync(
              path.resolve(__dirname, "./fixtures/index.html"),
            );

            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(response.text, fileData.toString());
          });

          it('should return the "200" code for the "GET" request to the subdirectory with "index.html" #2', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "directory/nested-directory/index.html"),
            );

            const response = await req.get("/directory/nested-directory/");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(response.text, fileData.toString());
          });

          it('should return the "200" code for the "GET" request to the subdirectory with "index.html" without trailing slash', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "directory/nested-directory/index.html"),
            );

            const response = await req.get("/directory/nested-directory");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(response.text, fileData.toString());
          });

          it('should return the "200" code for the "GET" request to the subdirectory with "index.html" #3', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "directory/nested-directory/index.html"),
            );

            const response = await req.get(
              "/directory/nested-directory/index.html",
            );

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(response.text, fileData.toString());
          });

          it('should return the "416" code for the "GET" request with the invalid range header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("Range", "bytes=9999999-");

            assert.strictEqual(response.statusCode, 416);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes */${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              response.text,
              `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Range Not Satisfiable</pre>
</body>
</html>`,
            );
          });

          it('should return the "206" code for the "GET" request with the valid range header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 3000-3500/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent.slice(3000, 3501));
            assert.strictEqual(response.text.length, 501);
          });

          it('should return the "206" code for the "HEAD" request with the valid range header', async () => {
            const response = await req
              .head("/bundle.js")
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 3000-3500/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, undefined);
          });

          it('should return the "206" code for the "GET" request with the valid range header (lowercase)', async () => {
            const response = await req
              .get("/bundle.js")
              .set("range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 3000-3500/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent.slice(3000, 3501));
            assert.strictEqual(response.text.length, 501);
          });

          it('should return the "206" code for the "GET" request with the valid range header (uppercase)', async () => {
            const response = await req
              .get("/bundle.js")
              .set("RANGE", "BYTES=3000-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 3000-3500/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent.slice(3000, 3501));
            assert.strictEqual(response.text.length, 501);
          });

          it('should return the "206" code for the "GET" request with the valid range header when range starts with 0', async () => {
            const response = await req
              .get("/bundle.js")
              .set("Range", "bytes=0-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 0-3500/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "3501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent.slice(0, 3501));
            assert.strictEqual(response.text.length, 3501);
          });

          it('should return the "206" code for the "GET" request with the valid range header with multiple values', async () => {
            const response = await req
              .get("/bundle.js")
              .set("Range", "bytes=0-499, 499-800");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-range"],
              `bytes 0-800/${Buffer.byteLength(codeContent)}`,
            );
            assert.strictEqual(response.headers["content-length"], "801");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent.slice(0, 801));
            assert.strictEqual(response.text.length, 801);
          });

          it('should return the "200" code for the "GET" request with malformed range header which is ignored', async () => {
            const response = await req.get("/bundle.js").set("Range", "abc");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return the "200" code for the "GET" request with malformed range header which is ignored #2', async () => {
            const response = await req.get("/bundle.js").set("Range", "bytes");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return the "206" code and a "multipart/byteranges" body for the "GET" request with multiple ranges', async () => {
            const size = Buffer.byteLength(codeContent);
            const response = await rawBody(
              req.get("/bundle.js").set("Range", "bytes=3200-3300, 3000-3100"),
            );

            assert.strictEqual(response.statusCode, 206);
            assert.match(
              response.headers["content-type"],
              /^multipart\/byteranges; boundary=[0-9a-f]+$/,
            );
            assert.strictEqual(response.headers["content-range"], undefined);
            assert.strictEqual(
              response.headers["content-length"],
              String(response.body.byteLength),
            );

            // In the order asked for, each under the file's own type.
            assert.deepStrictEqual(
              parseByteranges(response.body, response.headers["content-type"]),
              [
                {
                  headers: {
                    "content-type": getContentTypeHeader(),
                    "content-range": `bytes 3200-3300/${size}`,
                  },
                  body: codeContent.slice(3200, 3301),
                },
                {
                  headers: {
                    "content-type": getContentTypeHeader(),
                    "content-range": `bytes 3000-3100/${size}`,
                  },
                  body: codeContent.slice(3000, 3101),
                },
              ],
            );
          });

          it('should return the "500" code for the "GET" request with multiple ranges to a file that cannot be read', async () => {
            const { outputFileSystem } = instance.context;
            const { createReadStream } = outputFileSystem;
            const spy = mock.method(outputFileSystem, "readFileSync", () => {
              throw new Error("error");
            });

            // Read whole, without a stream, so the read happens where the
            // multipart body is built.
            outputFileSystem.createReadStream = null;

            try {
              const response = await req
                .get("/bundle.js")
                .set("Range", "bytes=0-9,20-29");

              assert.strictEqual(response.statusCode, 500);
            } finally {
              outputFileSystem.createReadStream = createReadStream;
              spy.mock.restore();
            }
          });

          it('should return the "200" code and the whole file for the "GET" request with more than 200 copies of one range', async () => {
            // One range once merged, but still 201 asked for.
            const response = await req
              .get("/bundle.js")
              .set(
                "Range",
                `bytes=${Array.from({ length: 201 }, () => "0-9").join(",")}`,
              );

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.text, codeContent);
          });

          it('should order the "multipart/byteranges" parts by the first range each one holds', async () => {
            const size = Buffer.byteLength(codeContent);
            const response = await rawBody(
              req.get("/bundle.js").set("Range", "bytes=100-200,400-500,0-300"),
            );

            assert.strictEqual(response.statusCode, 206);
            // `0-300` holds `100-200`, the first range asked for.
            assert.deepStrictEqual(
              parseByteranges(
                response.body,
                response.headers["content-type"],
              ).map((part) => part.headers["content-range"]),
              [`bytes 0-300/${size}`, `bytes 400-500/${size}`],
            );
          });

          it('should return the "200" code and the whole file for the "GET" request with more than 200 ranges', async () => {
            // Apart, so none of them merge.
            const ranges = [];

            for (let index = 0; index < 201; index++) {
              ranges.push(`${index * 2}-${index * 2}`);
            }

            const response = await req
              .get("/bundle.js")
              .set("Range", `bytes=${ranges.join(",")}`);

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text, codeContent);
          });

          it('should abort a "multipart/byteranges" response whose later range fails to read, and keep serving', async () => {
            const { outputFileSystem } = instance.context;
            const { createReadStream } = outputFileSystem;
            let calls = 0;

            /**
             * The real stream, except that the second one opened — the second
             * range's, after the first part is already sent — fails.
             * @param {...unknown} args what `createReadStream` is called with
             * @returns {import("fs").ReadStream} the stream
             */
            outputFileSystem.createReadStream = (...args) => {
              calls += 1;

              const stream = createReadStream.apply(outputFileSystem, args);

              if (calls === 2) {
                process.nextTick(() =>
                  stream.destroy(new Error("the file went away")),
                );
              }

              return stream;
            };

            try {
              // Cut off: the client sees the connection end mid-body.
              const outcome = await rawBody(
                req.get("/bundle.js").set("Range", "bytes=0-9,5000-5099"),
              ).then(
                () => "completed",
                () => "aborted",
              );

              assert.strictEqual(outcome, "aborted");
            } finally {
              outputFileSystem.createReadStream = createReadStream;
            }

            assert.strictEqual(calls, 2);

            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return the "206" code and the "multipart/byteranges" headers for the "HEAD" request with multiple ranges', async () => {
            const response = await req
              .head("/bundle.js")
              .set("Range", "bytes=0-9,20-29");

            assert.strictEqual(response.statusCode, 206);
            assert.match(
              response.headers["content-type"],
              /^multipart\/byteranges; boundary=[0-9a-f]+$/,
            );
            assert.ok(Number(response.headers["content-length"]) > 20);
            assert.strictEqual(response.text, undefined);
          });

          it('should return the "404" code for the "GET" request with to the non-public path', async () => {
            const response = await req.get("/nonpublic/");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return the "404" code for the "GET" request to the deleted file', async () => {
            const spy = mock.method(
              instance.context.outputFileSystem,
              "readFileSync",
              () => {
                throw new Error("error");
              },
            );

            const response = await req.get(
              "/public/throw-an-exception-on-readFileSync.txt/",
            );

            assert.strictEqual(response.statusCode, 404);

            spy.mock.restore();
          });

          it('should return "200" code code for the "GET" request to the file without extension', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "unknown"),
            );

            const response = await req.get("/unknown");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
          });

          it('should return "200" code for the "GET" request and "Content-Length" to the file with unicode', async () => {
            const response = await req.get("/byte-length.html");

            assert.strictEqual(response.statusCode, 200);

            assert.strictEqual(response.text, "\u00BD + \u00BC = \u00BE");
            assert.strictEqual(response.headers["content-length"], "12");

            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              fs.existsSync(path.resolve(outputPath, "bundle.js")),
              false,
            );
          });

          it('should return "200" code for the "GET" request and "Content-Length" of "0" when file is empty', async () => {
            const response = await req.get("/empty-file.txt");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["content-length"], "0");
            assert.strictEqual(
              response.headers["content-type"],
              "text/plain; charset=utf-8",
            );
          });

          it('should return the "200" code for the "GET" request to the "image image.svg" file', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image image.svg"),
            );

            const response = await req.get("/image image.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
          });

          const malformedUrl = getMalformedUrlResponse(name);

          it(`should return the "${malformedUrl.code}" code for the "GET" request to the "%FF" file`, async () => {
            const response = await req.get("/%FF");

            assert.strictEqual(response.statusCode, malformedUrl.code);
            assert.deepStrictEqual(
              response.headers["content-type"],
              malformedUrl.contentType,
            );
          });
        });

        describe("should work in multi-compiler mode", () => {
          before(async () => {
            const compiler = getCompiler(webpackMultiConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file for the first compiler', async () => {
            const response = await req.get("/static-one/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a non existing file for the first compiler', async () => {
            const response = await req.get("/static-one/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the first compiler', async () => {
            const response = await req.get("/static-one/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the first compiler', async () => {
            const response = await req.get("/static-one/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request for the bundle file for the second compiler', async () => {
            const response = await req.get("/static-two/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a non existing file for the second compiler', async () => {
            const response = await req.get("/static-two/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the "public" path for the second compiler', async () => {
            const response = await req.get("/static-two/");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the "index" option for the second compiler', async () => {
            const response = await req.get("/static-two/index.html");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the non-public path', async () => {
            const response = await req.get("/static-three/");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });

          it('should return "404" code for GET request to the non-public path #2', async () => {
            const response = await req.get("/static-three/invalid.js");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });

          it('should return "404" code for GET request to the non-public path #3', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });
        });

        describe("should work in multi-compiler mode with `devServer` false", () => {
          const outputPath = path.resolve(
            __dirname,
            "./outputs/dev-server-false",
          );

          before(async () => {
            const compiler = getCompiler(webpackMultiDevServerFalseConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it('should return "404" code for GET request to the bundle file for the first compiler', async () => {
            const bundlePath = path.resolve(
              __dirname,
              "./outputs/dev-server-false/js3/",
            );

            const response = await req.get("/static-one/bundle.js");

            assert.strictEqual(response.statusCode, 404);

            // Stored in the real fs
            assert.strictEqual(
              fs.existsSync(path.resolve(bundlePath, "bundle.js")),
              true,
            );
          });

          it('should return "404" code for GET request to a non existing file for the first compiler', async () => {
            const response = await req.get("/static-one/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the "public" path for the first compiler', async () => {
            const response = await req.get("/static-one/");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the "index" option for the first compiler', async () => {
            const response = await req.get("/static-one/index.html");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request for the bundle file for the second compiler', async () => {
            const bundlePath = path.resolve(
              __dirname,
              "./outputs/dev-server-false/js4/",
            );

            const response = await req.get("/static-two/bundle.js");

            assert.strictEqual(response.statusCode, 200);

            // stored in memory
            assert.strictEqual(
              fs.existsSync(path.resolve(bundlePath, "bundle.js")),
              false,
            );
          });

          it('should return "404" code for GET request to a non existing file for the second compiler', async () => {
            const response = await req.get("/static-two/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the second compiler', async () => {
            const response = await req.get("/static-two/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the second compiler', async () => {
            const response = await req.get("/static-two/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the non-public path', async () => {
            const response = await req.get("/static-three/");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });
        });

        describe("should work with difference requests", () => {
          const basicOutputPath = path.resolve(__dirname, "./outputs/basic");
          const fixtures = [
            {
              urls: [
                {
                  value: "bundle.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
                {
                  value: "",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "index.html",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "invalid.js",
                  contentType: get404ContentTypeHeader(name),
                  code: 404,
                },
                {
                  value: "complex",
                  contentType: get404ContentTypeHeader(name),
                  code: 404,
                },
                {
                  value: "complex/invalid.js",
                  contentType: get404ContentTypeHeader(name),
                  code: 404,
                },
                {
                  value: "complex/complex",
                  contentType: get404ContentTypeHeader(name),
                  code: 404,
                },
                {
                  value: "complex/complex/invalid.js",
                  contentType: get404ContentTypeHeader(name),
                  code: 404,
                },
                {
                  value: "%",
                  ...getMalformedUrlResponse(name),
                },
              ],
            },
            {
              file: "config.json",
              data: JSON.stringify({ foo: "bar" }),
              urls: [
                {
                  value: "config.json",
                  contentType: "application/json; charset=utf-8",
                  code: 200,
                },
              ],
            },
            {
              file: "image.svg",
              data: "<svg>SVG</svg>",
              urls: [
                {
                  value: "image.svg",
                  contentType: "image/svg+xml",
                  code: 200,
                },
              ],
            },
            {
              file: "foo.js",
              data: 'console.log("foo");',
              urls: [
                {
                  value: "foo.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "/complex/foo.js",
              data: 'console.log("foo");',
              urls: [
                {
                  value: "complex/foo.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
                {
                  value: "complex/./foo.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
                {
                  value: "complex/foo/../foo.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "/complex/complex/foo.js",
              data: 'console.log("foo");',
              urls: [
                {
                  value: "complex/complex/foo.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "/föö.js",
              data: 'console.log("foo");',
              urls: [
                // Express encodes the URI component, so we do the same
                {
                  value: "f%C3%B6%C3%B6.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              // fastify uses the `frameworkErrors` option to handle broken URLs
              file: name === "fastify" ? "/foo/foo.js" : "/%foo%/%foo%.js",
              data: 'console.log("foo");',
              urls: [
                // Filenames can contain characters not allowed in URIs
                {
                  value: name === "fastify" ? "foo/foo.js" : "%foo%/%foo%.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "test.html",
              data: "<div>test</div>",
              urls: [
                {
                  value: "test.html?foo=bar",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "test.html?foo=bar#hash",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
              ],
            },
            {
              file: "pathname with spaces.js",
              data: 'console.log("foo");',
              urls: [
                {
                  value: "pathname%20with%20spaces.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "dirname with spaces/filename with spaces.js",
              data: 'console.log("foo");',
              urls: [
                {
                  value: "dirname%20with%20spaces/filename%20with%20spaces.js",
                  contentType: getContentTypeHeader(),
                  code: 200,
                },
              ],
            },
            {
              file: "filename-name-with-dots/mono-v6.x.x",
              data: "content with .",
              urls: [
                {
                  value: "filename-name-with-dots/mono-v6.x.x",
                  code: 200,
                },
              ],
            },
            {
              file: "noextension",
              data: "noextension content",
              urls: [
                {
                  value: "noextension",
                  code: 200,
                },
              ],
            },
            {
              file: "3dAr.usdz",
              data: "3dAr.usdz content",
              urls: [
                {
                  value: "3dAr.usdz",
                  contentType: "model/vnd.usdz+zip",
                  code: 200,
                },
              ],
            },
            {
              file: "hello.wasm",
              data: "hello.wasm content",
              urls: [
                {
                  value: "hello.wasm",
                  contentType: "application/wasm",
                  code: 200,
                },
              ],
            },
            {
              file: "windows.txt",
              data: "windows.txt content",
              urls: [
                {
                  value: "windows.txt",
                  contentType: "text/plain; charset=utf-8",
                  code: 200,
                },
              ],
            },
            {
              file: "windows 2.txt",
              data: "windows 2.txt content",
              urls: [
                {
                  value: "windows%202.txt",
                  contentType: "text/plain; charset=utf-8",
                  code: 200,
                },
              ],
            },
            {
              file: "test & test & %20.txt",
              data: "test & test & %20.txt content",
              urls: [
                {
                  value: "test%20%26%20test%20%26%20%2520.txt",
                  contentType: "text/plain; charset=utf-8",
                  code: 200,
                },
              ],
            },
            {
              file: "foo/index.html/index.html/index.html",
              data: "<div>test</div>",
              urls: [
                {
                  value: "foo",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/index.html",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/index.html/",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/index.html/index.html",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/index.html/index.html/",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
                {
                  value: "foo/index.html/index.html/index.html",
                  contentType: "text/html; charset=utf-8",
                  code: 200,
                },
              ],
            },
          ];

          const configurations = [
            {
              output: { path: basicOutputPath, publicPath: "" },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "dist"),
                publicPath: "",
              },
              publicPathForRequest: "/",
            },
            {
              output: { path: basicOutputPath, publicPath: "/" },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "dist"),
                publicPath: "/",
              },
              publicPathForRequest: "/",
            },
            {
              output: { path: basicOutputPath, publicPath: "/static" },
              publicPathForRequest: "/static/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "dist"),
                publicPath: "/static",
              },
              publicPathForRequest: "/static/",
            },
            {
              output: { path: basicOutputPath, publicPath: "/static/" },
              publicPathForRequest: "/static/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "dist"),
                publicPath: "/static/",
              },
              publicPathForRequest: "/static/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "dist/#leadinghash"),
                publicPath: "/",
              },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: basicOutputPath,
                publicPath: "http://127.0.0.1/",
              },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: basicOutputPath,
                publicPath: "http://127.0.0.1:3000/",
              },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: basicOutputPath,
                publicPath: "//test.domain/",
              },
              publicPathForRequest: "/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "my static"),
                publicPath: "/static/",
              },
              publicPathForRequest: "/static/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "my%20static"),
                publicPath: "/static/",
              },
              publicPathForRequest: "/static/",
            },
            {
              output: {
                path: path.join(basicOutputPath, "my %20 static"),
                publicPath: "/my%20static/",
              },
              publicPathForRequest: "/my%20static/",
            },
          ];

          for (const configuration of configurations) {
            describe(`should work handle requests with "${path.relative(basicOutputPath, configuration.output.path)}" served at "${configuration.output.publicPath}"`, () => {
              const { output, publicPathForRequest } = configuration;
              const { path: outputPath, publicPath } = output;

              let compiler;

              before(async () => {
                compiler = getCompiler({
                  ...webpackConfig,
                  output: {
                    filename: "bundle.js",
                    path: outputPath,
                    publicPath,
                  },
                });

                [server, req, instance] = await frameworkFactory(
                  name,
                  framework,
                  compiler,
                );

                const {
                  context: {
                    outputFileSystem: { mkdirSync, writeFileSync },
                  },
                } = instance;

                for (const { file, data } of fixtures) {
                  if (file) {
                    const fullPath = path.join(outputPath, file);

                    mkdirSync(path.dirname(fullPath), { recursive: true });
                    writeFileSync(fullPath, data);
                  }
                }
              });

              after(async () => {
                await close(server, instance);
              });

              for (const { data, urls } of fixtures) {
                for (const { value, contentType, code } of urls) {
                  it(`should return the "${code}" code for the "GET" request for the "${value}" url`, async () => {
                    const response = await req.get(
                      `${publicPathForRequest}${value}`,
                    );

                    assert.deepStrictEqual(response.statusCode, code);

                    if (data) {
                      assert.deepStrictEqual(
                        response.headers["content-length"],
                        String(data.length),
                      );
                    }

                    if (contentType) {
                      assert.deepStrictEqual(
                        response.headers["content-type"],
                        contentType,
                      );
                    }
                  });
                }
              }
            });
          }
        });

        describe('should respect the value of the "Content-Type" header from other middleware', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,

              undefined,
              {
                setupMiddlewares: (middlewares) => {
                  if (name === "koa") {
                    middlewares.unshift(async (ctx, next) => {
                      await next();

                      ctx.set(
                        "Content-Type",
                        "application/vnd.test+octet-stream",
                      );
                    });
                  } else if (name === "hapi") {
                    middlewares.unshift({
                      plugin: {
                        name: "myPlugin",
                        version: "1.0.0",
                        register(innerServer) {
                          innerServer.ext("onRequest", (innerRequest, h) => {
                            innerRequest.raw.res.setHeader(
                              "Content-Type",
                              "application/vnd.test+octet-stream",
                            );

                            return h.continue;
                          });
                        },
                      },
                    });
                  } else if (name === "hono") {
                    middlewares.unshift(async (c, next) => {
                      await next();

                      c.header(
                        "Content-Type",
                        "application/vnd.test+octet-stream",
                      );
                    });
                  } else {
                    middlewares.unshift((req, res, next) => {
                      // Express API
                      if (res.set) {
                        res.set(
                          "Content-Type",
                          "application/vnd.test+octet-stream",
                        );
                      }
                      // Connect API
                      else {
                        res.setHeader(
                          "Content-Type",
                          "application/vnd.test+octet-stream",
                        );
                      }

                      next();
                    });
                  }

                  return middlewares;
                },
              },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should not modify the "Content-Type" header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "application/vnd.test+octet-stream",
            );
          });
        });

        describe('should work without "output" options', () => {
          before(async () => {
            const compiler = getCompiler({
              ...webpackConfig,
              output: undefined,
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get("/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with trailing slash at the end of the "option.path" option', () => {
          before(async () => {
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: path.resolve(__dirname, "./outputs/basic/"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get("/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with the broken "publicPath" option (malformed URI parsed as "/")', () => {
          let compiler;

          const outputPath = path.resolve(__dirname, "./outputs/basic");

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
                publicPath: "http/s://test:malformed%5Med@test.example.com",
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "400" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect empty "output.publicPath" and "output.path" options', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get("/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should respect "output.publicPath" and "output.path" options', () => {
          before(async () => {
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                publicPath: "/static/",
                path: path.resolve(__dirname, "./outputs/other-basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/static/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the public path', async () => {
            const response = await req.get("/static/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get("/static/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });
        });

        describe('should respect "output.publicPath" and "output.path" options with hash substitutions', () => {
          let hash;

          before(async () => {
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                publicPath: "/static/[fullhash]/",
                path: path.resolve(
                  __dirname,
                  "./outputs/other-basic-[fullhash]",
                ),
              },
            });
            compiler.hooks.afterCompile.tap("wdm-test", ({ hash: h }) => {
              hash = h;
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            await new Promise((resolve) => {
              const interval = setInterval(() => {
                if (hash) {
                  clearInterval(interval);

                  resolve();
                }
              }, 10);
            });
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get(`/static/${hash}/bundle.js`);

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the public path', async () => {
            const response = await req.get(`/static/${hash}/`);

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get(`/static/${hash}/index.html`);

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode with hash substitutions', () => {
          let hashOne;
          let hashTwo;

          before(async () => {
            const compiler = getCompiler([
              {
                ...webpackMultiConfig[0],
                output: {
                  filename: "bundle.js",
                  path: path.resolve(
                    __dirname,
                    "./outputs/array-[fullhash]/static-one",
                  ),
                  publicPath: "/static-one/[fullhash]/",
                },
              },
              {
                ...webpackMultiConfig[1],
                output: {
                  filename: "bundle.js",
                  path: path.resolve(
                    __dirname,
                    "./outputs/array-[fullhash]/static-two",
                  ),
                  publicPath: "/static-two/[fullhash]/",
                },
              },
            ]);
            compiler.hooks.done.tap("wdm-test", (stats) => {
              const [one, two] = stats.stats;

              hashOne = one.hash;
              hashTwo = two.hash;
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            await new Promise((resolve) => {
              const interval = setInterval(() => {
                if (hashOne && hashTwo) {
                  clearInterval(interval);

                  resolve();
                }
              }, 10);
            });
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file for the first compiler', async () => {
            const response = await req.get(`/static-one/${hashOne}/bundle.js`);

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file for the first compiler', async () => {
            const response = await req.get(`/static-one/${hashOne}/invalid.js`);

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request for the second bundle file', async () => {
            const response = await req.get(`/static-one/${hashOne}/`);

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the first compiler', async () => {
            const response = await req.get(`/static-one/${hashOne}/index.html`);

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the bundle file for the second compiler', async () => {
            const response = await req.get(`/static-two/${hashTwo}/bundle.js`);

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
          });

          it('should return "404" code for GET request to nonexistent file for the second compiler', async () => {
            const response = await req.get(`/static-two/${hashTwo}/invalid.js`);

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });

          it('should return "404" code for GET request to the "public" path for the second compiler', async () => {
            const response = await req.get(`/static-two/${hashTwo}/`);

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the "index" option for the second compiler', async () => {
            const response = await req.get(`/static-two/${hashTwo}/index.html`);

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode with difference "publicPath" and "path"', () => {
          before(async () => {
            const compiler = getCompiler(webpackMultiConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file for the first compiler', async () => {
            const response = await req.get("/static-one/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file for the first compiler', async () => {
            const response = await req.get("/static-one/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the first compiler', async () => {
            const response = await req.get("/static-one/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the first compiler', async () => {
            const response = await req.get("/static-one/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the second bundle file', async () => {
            const response = await req.get("/static-two/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file for the second compiler', async () => {
            const response = await req.get("/static-two/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the second compiler', async () => {
            const response = await req.get("/static-two/");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "index" option for the second compiler', async () => {
            const response = await req.get("/static-two/index.html");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode with same "publicPath"', () => {
          before(async () => {
            const compiler = getCompiler([
              {
                ...webpackMultiConfig[0],
                output: {
                  filename: "bundle-one.js",
                  path: path.resolve(__dirname, "./outputs/array/static-one"),
                  publicPath: "/my-public/",
                },
              },
              {
                ...webpackMultiConfig[1],
                output: {
                  filename: "bundle-two.js",
                  path: path.resolve(__dirname, "./outputs/array/static-two"),
                  publicPath: "/my-public/",
                },
              },
            ]);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file for the first compiler', async () => {
            const response = await req.get("/my-public/bundle-one.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "200" code for GET request to the bundle file for the second compiler', async () => {
            const response = await req.get("/my-public/bundle-two.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file #1', async () => {
            const response = await req.get("/my-public/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path', async () => {
            const response = await req.get("/my-public/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option', async () => {
            const response = await req.get("/my-public/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to nonexistent file #2', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode with same "path"', () => {
          before(async () => {
            const compiler = getCompiler([
              {
                ...webpackMultiConfig[0],
                output: {
                  filename: "bundle-one.js",
                  path: path.resolve(__dirname, "./outputs/array/static-one"),
                  publicPath: "/one-public/",
                },
              },
              {
                ...webpackMultiConfig[1],
                output: {
                  filename: "bundle-two.js",
                  path: path.resolve(__dirname, "./outputs/array/static-one"),
                  publicPath: "/two-public/",
                },
              },
            ]);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file for the first compiler', async () => {
            const response = await req.get("/one-public/bundle-one.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file to the first bundle file', async () => {
            const response = await req.get("/one-public/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the first compiler', async () => {
            const response = await req.get("/one-public/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the first compiler', async () => {
            const response = await req.get("/one-public/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the bundle file for the second compiler', async () => {
            const response = await req.get("/two-public/bundle-two.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
          });

          it('should return "404" code for GET request to nonexistent file to the second bundle file', async () => {
            const response = await req.get("/two-public/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "200" code for GET request to the "public" path for the second compiler', async () => {
            const response = await req.get("/two-public/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "200" code for GET request to the "index" option for the second compiler', async () => {
            const response = await req.get("/two-public/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to nonexistent file', async () => {
            const response = await req.get("/static/invalid");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode, when the "output.publicPath" option presented in only one configuration (in first)', () => {
          before(async () => {
            const compiler = getCompiler(webpackClientServerConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/static/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
          });

          it('should return "404" code for GET request to nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the public path', async () => {
            const response = await req.get("/static/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the "index" option', async () => {
            const response = await req.get("/static/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode, when the "output.publicPath" option presented in only one configuration (in second)', () => {
          before(async () => {
            const compiler = getCompiler([
              webpackClientServerConfig[1],
              webpackClientServerConfig[0],
            ]);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/static/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the public path', async () => {
            const response = await req.get("/static/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the "index" option', async () => {
            const response = await req.get("/static/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe('should respect "output.publicPath" and "output.path" options in multi-compiler mode, when the "output.publicPath" option presented in only one configuration with same "path"', () => {
          before(async () => {
            const compiler = getCompiler([
              {
                ...webpackClientServerConfig[0],
                output: {
                  filename: "bundle-one.js",
                  path: path.resolve(__dirname, "./outputs/client-server/same"),
                  publicPath: "/static/",
                },
              },
              {
                ...webpackClientServerConfig[1],
                output: {
                  filename: "bundle-two.js",
                  path: path.resolve(__dirname, "./outputs/client-server/same"),
                },
              },
            ]);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return "200" code for GET request to the bundle file', async () => {
            const response = await req.get("/static/bundle-one.js");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "404" code for GET request to a nonexistent file', async () => {
            const response = await req.get("/static/invalid.js");

            assert.strictEqual(response.statusCode, 404);
          });

          it('should return "404" code for GET request to the public path', async () => {
            const response = await req.get("/static/");

            assert.strictEqual(response.statusCode, 200);
          });

          it('should return "200" code for GET request to the non-public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return "404" code for GET request to the "index" option', async () => {
            const response = await req.get("/static/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe("should handle an earlier request if a change happened while compiling", () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            let invalidated = false;

            compiler.hooks.afterDone.tap("Invalidated", () => {
              if (!invalidated) {
                instance.invalidate();

                invalidated = true;
              }
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });
        });

        describe("should handle custom fs errors and response 500 code", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-500",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );

            instance.context.outputFileSystem.createReadStream =
              function createReadStream(...args) {
                const brokenStream = new this.ReadStream(...args);

                brokenStream._read = function _read() {
                  this.emit("error", new Error("test"));
                  this.end();
                  this.destroy();
                };

                return brokenStream;
              };

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = (file, callback) => {
              callback(new Error("test"));
            };
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "500" code for the "GET" request to the "image.svg" file', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 500);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(
              response.text,
              "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Error</title>\n" +
                "</head>\n" +
                "<body>\n" +
                "<pre>Internal Server Error</pre>\n" +
                "</body>\n" +
                "</html>",
            );
          });
        });

        describe("should handle known fs errors and response 404 code", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-404",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );

            instance.context.outputFileSystem.readFileSync =
              function readFileSync() {
                const error = new Error("test");

                error.code = "ENAMETOOLONG";

                throw error;
              };
            instance.context.outputFileSystem.createReadStream = null;

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = (file, callback) => {
              const error = new Error("test");

              error.code = "ENAMETOOLONG";
              callback(error);
            };
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "404" code for the "GET" request to the "image.svg" file', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 404);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(
              response.text,
              "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Error</title>\n" +
                "</head>\n" +
                "<body>\n" +
                "<pre>Not Found</pre>\n" +
                "</body>\n" +
                "</html>",
            );
          });
        });

        describe("should handle known fs errors and response 404 code #2", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-404",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );

            instance.context.outputFileSystem.createReadStream =
              function createReadStream(...args) {
                const brokenStream = new this.ReadStream(...args);

                brokenStream._read = function _read() {
                  const error = new Error("test");

                  error.code = "ENAMETOOLONG";

                  this.emit("error", error);
                  this.end();
                  this.destroy();
                };

                return brokenStream;
              };

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = (file, callback) => {
              const error = new Error("test");

              error.code = "ENAMETOOLONG";
              callback(error);
            };
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "404" code for the "GET" request to the "image.svg" file', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 404);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(
              response.text,
              "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Error</title>\n" +
                "</head>\n" +
                "<body>\n" +
                "<pre>Not Found</pre>\n" +
                "</body>\n" +
                "</html>",
            );
          });
        });

        describe("should work without `fs.createReadStream`", () => {
          let compiler;
          let codeContent;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-no-createReadStream",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });
            compiler.hooks.afterCompile.tap("wdm-test", (params) => {
              codeContent = params.assets["bundle.js"].source();
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );

            instance.context.outputFileSystem.createReadStream = null;
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              String(Buffer.byteLength(codeContent)),
            );
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.deepStrictEqual(response.text, codeContent);
          });

          it('should return the "200" code for the "GET" request to the "image.svg" file', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image.svg"),
            );

            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
          });

          it('should return the "200" code for the "HEAD" request to the "image.svg" file', async () => {
            const fileData = instance.context.outputFileSystem.readFileSync(
              path.resolve(outputPath, "image.svg"),
            );

            const response = await req.head("/image.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-length"],
              fileData.byteLength.toString(),
            );
            assert.strictEqual(
              response.headers["content-type"],
              "image/svg+xml",
            );
            assert.deepStrictEqual(response.body, {});
          });
        });

        describe("should handle custom fs errors and response 500 code without `fs.createReadStream`", () => {
          let compiler;
          // Try to disable this

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-500",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );

            instance.context.outputFileSystem.readFileSync =
              function readFileSync() {
                throw new Error("test");
              };
            instance.context.outputFileSystem.createReadStream = null;

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = (file, callback) => {
              callback(new Error("test"));
            };
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "500" code for the "GET" request to the "image.svg" file', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 500);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(
              response.text,
              "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Error</title>\n" +
                "</head>\n" +
                "<body>\n" +
                "<pre>Internal Server Error</pre>\n" +
                "</body>\n" +
                "</html>",
            );
          });
        });

        describe("should work when headers are already sent", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-headers-sent",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {},
              {
                setupMiddlewares: (middlewares) => {
                  if (name === "hapi") {
                    // There's no such thing as "the next route handler" in hapi. One request is matched to one or no route handlers.
                  } else if (name === "koa") {
                    middlewares.unshift(async (ctx, next) => {
                      ctx.url = "/index.html";

                      await next();
                    });
                  } else if (name === "hono") {
                    // Hono doesn't have this problem due design
                  } else {
                    middlewares.unshift({
                      route: "/",
                      fn: (oldReq, res, next) => {
                        oldReq.url = "/index.html";
                        next();
                      },
                    });
                  }

                  return middlewares;
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.html"),
              "HTML",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return the "200" code for the "HEAD" request to the bundle file', async () => {
            const response = await req.head("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(response.text, undefined);
          });
        });

        if (!["hapi", "hono"].includes(name)) {
          describe("should work when req.url is modified by middleware to a file with encoded characters", () => {
            let compiler;

            const outputPath = path.resolve(
              __dirname,
              "./outputs/basic-test-modified-url-encoded",
            );

            before(async () => {
              compiler = getCompiler({
                ...webpackConfig,
                output: {
                  filename: "bundle.js",
                  path: outputPath,
                },
              });

              [server, req, instance] = await frameworkFactory(
                name,
                framework,
                compiler,
                {},
                {
                  setupMiddlewares: (middlewares) => {
                    if (name === "koa") {
                      middlewares.unshift(async (ctx, next) => {
                        ctx.url = "/file with spaces.html";

                        await next();
                      });
                    } else {
                      middlewares.unshift({
                        route: "/",
                        fn: (oldReq, res, next) => {
                          oldReq.url = "/file with spaces.html";
                          next();
                        },
                      });
                    }

                    return middlewares;
                  },
                },
              );

              instance.context.outputFileSystem.mkdirSync(outputPath, {
                recursive: true,
              });
              instance.context.outputFileSystem.writeFileSync(
                path.resolve(outputPath, "file with spaces.html"),
                "HTML with spaces",
              );
            });

            after(async () => {
              await close(server, instance);
            });

            it('should return the "200" code for the "GET" request when req.url is rewritten to a path with spaces', async () => {
              const response = await req.get("/any-path");

              assert.strictEqual(response.statusCode, 200);
              assert.strictEqual(
                response.headers["content-type"],
                "text/html; charset=utf-8",
              );
              assert.strictEqual(response.text, "HTML with spaces");
            });
          });
        }

        describe("should work and don't call the next middleware for finished or errored requests by default", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-headers-sent",
          );

          let nextWasCalled = false;

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "weak",
                lastModified: true,
              },
              {
                setupMiddlewares: (middlewares) => {
                  if (name === "hapi") {
                    // There's no such thing as "the next route handler" in hapi. One request is matched to one or no route handlers.
                  } else if (name === "koa") {
                    middlewares.push(async () => {
                      nextWasCalled = true;
                    });
                  } else if (name === "hono") {
                    // Hono doesn't have this problem due design
                  } else {
                    middlewares.push(() => {
                      nextWasCalled = true;
                    });
                  }

                  return middlewares;
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.html"),
              "HTML",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.text"),
              "text",
            );

            const originalMethod =
              instance.context.outputFileSystem.createReadStream;

            instance.context.outputFileSystem.createReadStream =
              function createReadStream(...args) {
                if (args[0].endsWith("image.svg")) {
                  const brokenStream = new this.ReadStream(...args);

                  brokenStream._read = function _read() {
                    const error = new Error("test");
                    error.code = "ENAMETOOLONG";
                    this.emit("error", error);
                    this.end();
                    this.destroy();
                  };

                  return brokenStream;
                }

                return originalMethod(...args);
              };

            const originalReadFile = instance.context.outputFileSystem.readFile;

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = function readFile(
              file,
              ...args
            ) {
              if (file.endsWith("image.svg")) {
                const error = new Error("test");

                error.code = "ENAMETOOLONG";
                args[args.length - 1](error);

                return;
              }

              originalReadFile.call(this, file, ...args);
            };
          });

          after(async () => {
            await close(server, instance);
          });

          it("should work with piping stream", async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.strictEqual(nextWasCalled, false);
          });

          it("should not allow to get files above root", async () => {
            const response = await req.get(
              "/public/..%2f../middleware.test.js",
            );

            assert.strictEqual(response.statusCode, 403);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              response.text,
              `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Forbidden</pre>
</body>
</html>`,
            );
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "412" code for the "GET" request to the bundle file with etag and wrong "if-match" header', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/file.text")
              .set("if-match", "test");

            assert.strictEqual(response2.statusCode, 412);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "416" code for the "GET" request with the invalid range header', async () => {
            const response = await req
              .get("/file.text")
              .set("Range", "bytes=9999999-");

            assert.strictEqual(response.statusCode, 416);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              response.text,
              `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Range Not Satisfiable</pre>
</body>
</html>`,
            );
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "404" code for the "GET" request to the "image.svg" file when it throws a reading error', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 404);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.deepStrictEqual(
              response.text,
              "<!DOCTYPE html>\n" +
                '<html lang="en">\n' +
                "<head>\n" +
                '<meta charset="utf-8">\n' +
                "<title>Error</title>\n" +
                "</head>\n" +
                "<body>\n" +
                "<pre>Not Found</pre>\n" +
                "</body>\n" +
                "</html>",
            );
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "200" code for the "HEAD" request to the bundle file', async () => {
            const response = await req.head("/file.text");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.text, undefined);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "304" code for the "GET" request to the bundle file with etag and "if-none-match"', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/file.text")
              .set("if-none-match", response1.headers.etag);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(response2.headers.etag, undefined);
            assert.strictEqual(response2.headers.etag.startsWith("W/"), true);

            const response3 = await req
              .get("/file.text")
              .set("if-none-match", response1.headers.etag);

            assert.strictEqual(response3.statusCode, 304);
            assert.notStrictEqual(response3.headers.etag, undefined);
            assert.strictEqual(response3.headers.etag.startsWith("W/"), true);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "304" code for the "GET" request to the bundle file with lastModified and "if-modified-since" header', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/file.text")
              .set("if-modified-since", response1.headers["last-modified"]);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );

            const response3 = await req
              .get("/file.text")
              .set("if-modified-since", response2.headers["last-modified"]);

            assert.strictEqual(response3.statusCode, 304);
            assert.notStrictEqual(
              response3.headers["last-modified"],
              undefined,
            );
            assert.strictEqual(nextWasCalled, false);
          });
        });

        // @see https://github.com/webpack/webpack-dev-middleware/security/advisories/GHSA-g84c-rxfj-3j2c
        describe("should not allow path traversal when publicPath has no trailing slash", () => {
          let compiler;

          const rootPath = path.resolve(
            __dirname,
            "./outputs/traversal-no-slash-public-path",
          );
          const outputPath = path.resolve(rootPath, "dist");

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
                publicPath: "/static",
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.html"),
              "HTML",
            );
            // A sensitive file placed one level above the served output root.
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "../secret.txt"),
              "TOP SECRET",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should serve a legitimate file under the "/static" prefix', async () => {
            const response = await req.get("/static/index.html");

            assert.strictEqual(response.statusCode, 200);
          });

          it("should not allow to get files above root", async () => {
            const response = await req.get("/static../secret.txt");

            assert.strictEqual(response.statusCode, 403);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              response.text,
              `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Forbidden</pre>
</body>
</html>`,
            );
          });

          it("should refuse a traversal that lands back inside the root", async () => {
            // `..` that walks out and straight back in resolves to a file that
            // *is* inside the output root, so the containment check on the final
            // path has nothing to object to — this one is refused by the guard on
            // the stripped remainder instead. Served, it would be a second
            // spelling of `/static/index.html`, and a spelling whose shape is
            // indistinguishable from an escape.
            const response = await req.get("/static../dist/index.html");

            assert.strictEqual(response.statusCode, 403);
          });

          for (const url of [
            // cspell:disable-next-line -- `%2f` runs into the filename
            "/static..%2fsecret.txt",
            "/static%2e%2e/secret.txt",
            "/static/../secret.txt",
          ]) {
            it(`should not allow to get files above root with ${url}`, async () => {
              const response = await req.get(url);

              assert.notStrictEqual(response.statusCode, 200);
              assert.ok(!response.text.includes("TOP SECRET"));
            });
          }
        });

        describe("should call the next middleware for finished or errored requests when forwardError is enabled", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-test-errors-headers-sent",
          );

          let nextWasCalled = false;

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "weak",
                lastModified: true,
                forwardError: true,
              },
              {
                setupMiddlewares: (middlewares) => {
                  if (name === "hapi") {
                    // There's no such thing as "the next route handler" in hapi. One request is matched to one or no route handlers.
                  } else if (name === "koa") {
                    middlewares.push(async (ctx) => {
                      nextWasCalled = true;
                      ctx.status = 500;
                      ctx.body = "error";
                    });
                  } else if (name === "hono") {
                    middlewares.push(async (ctx) => {
                      nextWasCalled = true;
                      ctx.status(500);
                      return ctx.text("error");
                    });
                  } else {
                    middlewares.push((_error, _req, res, _next) => {
                      nextWasCalled = true;
                      res.statusCode = 500;
                      res.end("error");
                    });
                  }

                  return middlewares;
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.html"),
              "HTML",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "image.svg"),
              "svg image",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.text"),
              "text",
            );

            const originalMethod =
              instance.context.outputFileSystem.createReadStream;

            instance.context.outputFileSystem.createReadStream =
              function createReadStream(...args) {
                if (args[0].endsWith("image.svg")) {
                  const brokenStream = new this.ReadStream(...args);

                  brokenStream._read = function _read() {
                    const error = new Error("test");
                    error.code = "ENAMETOOLONG";
                    this.emit("error", error);
                    this.end();
                    this.destroy();
                  };

                  return brokenStream;
                }

                return originalMethod(...args);
              };

            const originalReadFile = instance.context.outputFileSystem.readFile;

            // Small files are read whole, with `readFile`: failed the same way.
            instance.context.outputFileSystem.readFile = function readFile(
              file,
              ...args
            ) {
              if (file.endsWith("image.svg")) {
                const error = new Error("test");

                error.code = "ENAMETOOLONG";
                args[args.length - 1](error);

                return;
              }

              originalReadFile.call(this, file, ...args);
            };
          });

          beforeEach(() => {
            nextWasCalled = false;
          });

          after(async () => {
            await close(server, instance);
          });

          it("should work with piping stream", async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "500" code for requests above root', async () => {
            const response = await req.get(
              "/public/..%2f../middleware.test.js",
            );

            assert.strictEqual(response.statusCode, 500);
            if (name !== "hapi") {
              assert.strictEqual(response.text, "error");
              assert.strictEqual(nextWasCalled, true);
            } else {
              assert.strictEqual(nextWasCalled, false);
            }
          });

          it('should return the "500" code for the "GET" request to the bundle file with etag and wrong "if-match" header', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/file.text")
              .set("if-match", "test");

            assert.strictEqual(response2.statusCode, 500);
            if (name !== "hapi") {
              assert.strictEqual(response2.text, "error");
              assert.strictEqual(nextWasCalled, true);
            } else {
              assert.strictEqual(nextWasCalled, false);
            }
          });

          it('should return the "500" code for the "GET" request with the invalid range header', async () => {
            const response = await req
              .get("/file.text")
              .set("Range", "bytes=9999999-");

            assert.strictEqual(response.statusCode, 500);
            if (name !== "hapi") {
              assert.strictEqual(response.text, "error");
              assert.strictEqual(nextWasCalled, true);
            } else {
              assert.strictEqual(nextWasCalled, false);
            }
          });

          it('should return the "500" code for the "GET" request to the "image.svg" file when it throws a reading error', async () => {
            const response = await req.get("/image.svg");

            assert.strictEqual(response.statusCode, 500);

            // hapi doesn't support passthrough errors?
            if (name === "hapi") {
              assert.strictEqual(nextWasCalled, false);
            } else {
              assert.strictEqual(nextWasCalled, true);
            }
          });

          it('should return the "200" code for the "HEAD" request to the bundle file', async () => {
            const response = await req.head("/file.text");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.text, undefined);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "304" code for the "GET" request to the bundle file with etag and "if-none-match"', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/file.text")
              .set("if-none-match", response1.headers.etag);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(response2.headers.etag, undefined);
            assert.strictEqual(response2.headers.etag.startsWith("W/"), true);

            const response3 = await req
              .get("/file.text")
              .set("if-none-match", response1.headers.etag);

            assert.strictEqual(response3.statusCode, 304);
            assert.notStrictEqual(response3.headers.etag, undefined);
            assert.strictEqual(response3.headers.etag.startsWith("W/"), true);
            assert.strictEqual(nextWasCalled, false);
          });

          it('should return the "304" code for the "GET" request to the bundle file with lastModified and "if-modified-since" header', async () => {
            const response1 = await req.get("/file.text");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/file.text")
              .set("if-modified-since", response1.headers["last-modified"]);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );

            const response3 = await req
              .get("/file.text")
              .set("if-modified-since", response2.headers["last-modified"]);

            assert.strictEqual(response3.statusCode, 304);
            assert.notStrictEqual(
              response3.headers["last-modified"],
              undefined,
            );
            assert.strictEqual(nextWasCalled, false);
          });
        });

        describe("should fallthrough for not found files", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/basic-not-found-files",
          );

          let nextWasCalled = false;

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {},
              {
                setupMiddlewares: (middlewares) => {
                  if (name === "hapi") {
                    nextWasCalled = true;
                  } else if (name === "koa") {
                    middlewares.push(async (ctx, next) => {
                      nextWasCalled = true;

                      await next();
                    });
                  } else if (name === "hono") {
                    middlewares.push(async (c, next) => {
                      await next();

                      nextWasCalled = true;
                    });
                  } else {
                    middlewares.push((req, res, next) => {
                      nextWasCalled = true;

                      next();
                    });
                  }

                  return middlewares;
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
          });

          after(async () => {
            await close(server, instance);
          });

          it("should work", async () => {
            const response = await req.get("/not-found.js");

            assert.strictEqual(response.statusCode, 404);
            assert.strictEqual(nextWasCalled, true);
          });
        });
      });

      describe("mimeTypes option", () => {
        describe('should set the correct value for "Content-Type" header to known MIME type', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.html"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to "file.html"', async () => {
            const response = await req.get("/file.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(response.text, "welcome");
          });
        });

        describe('should set the correct value for "Content-Type" header to specified MIME type', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                mimeTypes: {
                  myhtml: "text/html",
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.myhtml"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request "file.phtml"', async () => {
            const response = await req.get("/file.myhtml");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(response.text, "welcome");
          });
        });

        describe('should override value for "Content-Type" header for known MIME type', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                mimeTypes: {
                  jpg: "image/vnd.test+jpeg",
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.jpg"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request "file.jpg"', async () => {
            const response = await req.get("/file.jpg");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "image/vnd.test+jpeg",
            );
          });
        });

        describe('should not set "Content-Type" header for route not from outputFileSystem', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                mimeTypes: {
                  jpg: "image/vnd.test+jpeg",
                },
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request "file.jpg" with default content type', async () => {
            const response = await req.get("/file.jpg");

            assert.strictEqual(response.statusCode, 200);
            assert.match(
              response.headers["content-type"],
              name === "fastify" ? /text\/plain; charset=utf-8/ : /text\/html/,
            );
          });
        });
      });

      // The tests above set these options by their flat names, which the alias
      // folds in — so a regression that read the grouped shape wrongly would
      // still pass every one of them. This drives the grouped spelling through a
      // real response instead.
      describe("cache and mime options, grouped", () => {
        describe("should apply every grouped option to the response", () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                cache: {
                  control: "max-age=123456",
                  etag: "strong",
                  lastModified: true,
                },
                mime: {
                  default: "text/plain",
                  types: { mycustom: "text/x-y" },
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.unknown"),
              "welcome",
            );
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.mycustom"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("sends the headers `cache` asked for", async () => {
            const response = await req.get("/file.unknown");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["cache-control"],
              "max-age=123456",
            );
            assert.notStrictEqual(response.headers.etag, undefined);
            // `strong` rather than the `W/` a weak one carries.
            assert.strictEqual(response.headers.etag.startsWith("W/"), false);
            assert.notStrictEqual(response.headers["last-modified"], undefined);
          });

          it("falls back on the media type `mime.default` names", async () => {
            const response = await req.get("/file.unknown");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"].startsWith("text/plain"),
              true,
            );
            assert.strictEqual(response.text, "welcome");
          });

          it("resolves an extension `mime.types` registered", async () => {
            const response = await req.get("/file.mycustom");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"].startsWith("text/x-y"),
              true,
            );
          });
        });
      });

      describe("mimeTypeDefault option", () => {
        describe('should set the correct value for "Content-Type" header to unknown MIME type', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                mimeTypeDefault: "text/plain",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.unknown"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to "file.html"', async () => {
            const response = await req.get("/file.unknown");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"].startsWith("text/plain"),
              true,
            );
            assert.strictEqual(response.text, "welcome");
          });
        });
      });

      describe("watchOptions option", () => {
        describe("should work without value", () => {
          let compiler;
          let spy;

          before(async () => {
            compiler = getCompiler(webpackConfig);
            spy = mock.method(compiler, "watch");

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            spy.mock.restore();

            await close(server, instance);
          });

          it('should pass arguments to the "watch" method', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(spy.mock.callCount(), 1);
            assert.deepStrictEqual(spy.mock.calls[0].arguments[0], {});
          });
        });

        describe("should respect options from the configuration", () => {
          let compiler;
          let spy;

          before(async () => {
            compiler = getCompiler(webpackWatchOptionsConfig);

            spy = mock.method(compiler, "watch");

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            spy.mock.restore();

            await close(server, instance);
          });

          it('should pass arguments to the "watch" method', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(spy.mock.callCount(), 1);
            assert.deepStrictEqual(spy.mock.calls[0].arguments[0], {
              aggregateTimeout: 300,
              poll: true,
            });
          });
        });

        describe("should respect options from the configuration in multi-compile mode", () => {
          let compiler;
          let spy;

          before(async () => {
            compiler = getCompiler(webpackMultiWatchOptionsConfig);

            spy = mock.method(compiler, "watch");

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            spy.mock.restore();

            await close(server, instance);
          });

          it('should pass arguments to the "watch" method', async () => {
            const response1 = await req.get("/static-one/bundle.js");

            assert.strictEqual(response1.statusCode, 200);

            const response2 = await req.get("/static-two/bundle.js");

            assert.strictEqual(response2.statusCode, 200);
            assert.strictEqual(spy.mock.callCount(), 1);
            assert.deepStrictEqual(spy.mock.calls[0].arguments[0], [
              { aggregateTimeout: 800, poll: false },
              { aggregateTimeout: 300, poll: true },
            ]);
          });
        });
      });

      describe("writeToDisk option", () => {
        describe('should work with "true" value', () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-true",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
                publicPath: "/public/",
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: true },
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle file on disk", (t, done) => {
            req.get("/public/bundle.js").expect(200, (error) => {
              if (error) {
                return done(error);
              }

              const bundlePath = path.resolve(
                __dirname,
                "./outputs/write-to-disk-true/bundle.js",
              );

              assert.strictEqual(
                compiler.hooks.assetEmitted.taps.filter(
                  (hook) => hook.name === "DevMiddleware",
                ).length,
                0,
              );

              assert.strictEqual(fs.existsSync(bundlePath), true);

              compiler.hooks.done.tap("DevMiddlewareWriteToDiskTest", () => {
                assert.strictEqual(
                  compiler.hooks.assetEmitted.taps.filter(
                    (hook) => hook.name === "DevMiddleware",
                  ).length,
                  0,
                );
              });

              instance.invalidate(() => {
                done();
              });
            });
          });

          it("should not allow to get files above root", async () => {
            const response = await req.get(
              "/public/..%2f../middleware.test.js",
            );

            assert.strictEqual(response.statusCode, 403);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(
              response.text,
              `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Forbidden</pre>
</body>
</html>`,
            );
          });
        });

        describe('should work with "true" value when the `output.clean` is `true`', () => {
          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-true-with-clean",
          );

          let compiler;

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                clean: true,
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: true },
            );

            fs.mkdirSync(outputPath, {
              recursive: true,
            });
            fs.writeFileSync(path.resolve(outputPath, "test.json"), "{}");
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle file on disk", (t, done) => {
            req.get("/bundle.js").expect(200, (error) => {
              if (error) {
                return done(error);
              }

              const bundlePath = path.resolve(outputPath, "bundle.js");

              assert.strictEqual(
                fs.existsSync(path.resolve(outputPath, "test.json")),
                false,
              );

              assert.strictEqual(
                compiler.hooks.assetEmitted.taps.filter(
                  (hook) => hook.name === "DevMiddleware",
                ).length,
                0,
              );
              assert.strictEqual(fs.existsSync(bundlePath), true);

              compiler.hooks.done.tap("DevMiddlewareWriteToDiskTest", () => {
                assert.strictEqual(
                  compiler.hooks.assetEmitted.taps.filter(
                    (hook) => hook.name === "DevMiddleware",
                  ).length,
                  0,
                );

                done();
              });

              instance.invalidate(() => {
                done();
              });
            });
          });
        });

        describe('should work with "false" value', () => {
          let compiler;

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: path.resolve(__dirname, "./outputs/write-to-disk-false"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: false },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should not find the bundle file on disk", (t, done) => {
            req.get("/bundle.js").expect(200, (error) => {
              if (error) {
                return done(error);
              }

              const bundlePath = path.resolve(
                __dirname,
                "./outputs/write-to-disk-false/bundle.js",
              );

              assert.strictEqual(
                compiler.hooks.assetEmitted.taps.filter(
                  (hook) => hook.name === "DevMiddleware",
                ).length,
                0,
              );
              assert.strictEqual(fs.existsSync(bundlePath), false);

              compiler.hooks.done.tap("DevMiddlewareWriteToDiskTest", () => {
                assert.strictEqual(
                  compiler.hooks.assetEmitted.taps.filter(
                    (hook) => hook.name === "DevMiddleware",
                  ).length,
                  0,
                );

                done();
              });

              instance.invalidate(() => {
                done();
              });
            });
          });
        });

        describe('should work with "Function" value when it returns "true"', () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-function-true",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                writeToDisk: (filePath) => /bundle\.js$/.test(filePath),
              },
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle file on disk", async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);

            const bundlePath = path.resolve(
              __dirname,
              "./outputs/write-to-disk-function-true/bundle.js",
            );

            assert.strictEqual(fs.existsSync(bundlePath), true);
          });
        });

        describe('should work with "Function" value when it returns "false"', () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-function-false",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                writeToDisk: (filePath) => !/bundle\.js$/.test(filePath),
              },
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should not find the bundle file on disk", async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);

            const bundlePath = path.resolve(
              __dirname,
              "./outputs/write-to-disk-function-false/bundle.js",
            );

            assert.strictEqual(fs.existsSync(bundlePath), false);
          });
        });

        describe("should work when assets have query string", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-query-string",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackQueryStringConfig,
              output: {
                filename: "bundle.js?[contenthash]",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: true },
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle file on disk with no querystring", async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);

            const bundlePath = path.resolve(
              __dirname,
              "./outputs/write-to-disk-query-string/bundle.js",
            );

            assert.strictEqual(fs.existsSync(bundlePath), true);
          });
        });

        describe("should work in multi-compiler mode", () => {
          let compiler;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-multi-compiler/",
          );

          before(async () => {
            compiler = getCompiler([
              {
                ...webpackMultiWatchOptionsConfig[0],
                output: {
                  filename: "bundle.js",
                  path: path.resolve(
                    __dirname,
                    "./outputs/write-to-disk-multi-compiler/static-one",
                  ),
                  publicPath: "/static-one/",
                },
              },
              {
                ...webpackMultiWatchOptionsConfig[1],
                output: {
                  filename: "bundle.js",
                  path: path.resolve(
                    __dirname,
                    "./outputs/write-to-disk-multi-compiler/static-two",
                  ),
                  publicPath: "/static-two/",
                },
              },
            ]);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: true },
            );
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle files on disk", async () => {
            const response1 = await req.get("/static-one/bundle.js");

            assert.strictEqual(response1.statusCode, 200);

            const response2 = await req.get("/static-two/bundle.js");

            assert.strictEqual(response2.statusCode, 200);

            const bundleFiles = [
              "./outputs/write-to-disk-multi-compiler/static-one/bundle.js",
              "./outputs/write-to-disk-multi-compiler/static-one/index.html",
              "./outputs/write-to-disk-multi-compiler/static-one/svg.svg",
              "./outputs/write-to-disk-multi-compiler/static-two/bundle.js",
            ];

            for (const bundleFile of bundleFiles) {
              const bundlePath = path.resolve(__dirname, bundleFile);

              assert.strictEqual(fs.existsSync(bundlePath), true);
            }
          });
        });

        describe('should work with "[hash]"/"[fullhash]" in the "output.path" and "output.publicPath" option', () => {
          let compiler;
          let hash;

          const outputPath = path.resolve(
            __dirname,
            "./outputs/write-to-disk-with-hash/",
          );

          before(async () => {
            compiler = getCompiler({
              ...webpackConfig,

              output: {
                filename: "bundle.js",
                publicPath: "/static/[fullhash]/",
                path: path.resolve(
                  __dirname,
                  "./outputs/write-to-disk-with-hash/dist_[fullhash]",
                ),
              },
            });
            compiler.hooks.afterCompile.tap("wdm-test", ({ hash: h }) => {
              hash = h;
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { writeToDisk: true },
            );

            await new Promise((resolve) => {
              const interval = setInterval(() => {
                if (hash) {
                  clearInterval(interval);

                  resolve();
                }
              }, 10);
            });
          });

          after(async () => {
            await fs.promises.rm(outputPath, {
              recursive: true,
              force: true,
            });
            await close(server, instance);
          });

          it("should find the bundle file on disk", async () => {
            const response = await req.get(`/static/${hash}/bundle.js`);

            assert.strictEqual(response.statusCode, 200);

            const bundlePath = path.resolve(
              __dirname,
              `./outputs/write-to-disk-with-hash/dist_${hash}/bundle.js`,
            );

            assert.strictEqual(fs.existsSync(bundlePath), true);
          });
        });
      });

      describe("methods option", () => {
        let compiler;

        before(async () => {
          compiler = getCompiler(webpackConfig);

          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            {
              methods: ["POST"],
              publicPath: "/public/",
            },
          );
        });

        after(async () => {
          await close(server, instance);
        });

        it('should return the "200" code for the "POST" request to the bundle file', async () => {
          const response = await req.post("/public/bundle.js");

          assert.strictEqual(response.statusCode, 200);
        });

        it('should return the "404" code for the "GET" request to the bundle file', async () => {
          const response = await req.get("/public/bundle.js");

          assert.strictEqual(response.statusCode, 404);
        });

        it('should return the "404" code for the "HEAD" request to the bundle file', async () => {
          const response = await req.head("/public/bundle.js");

          assert.strictEqual(response.statusCode, 404);
        });
      });

      describe("headers option", () => {
        describe("works with object", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                headers: { "X-nonsense-1": "yes", "X-nonsense-2": "no" },
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and return headers', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["x-nonsense-1"], "yes");
            assert.strictEqual(response.headers["x-nonsense-2"], "no");
          });

          it('should return the "200" code for the "GET" request to path not in outputFileSystem but not return headers', async () => {
            const res = await req.get("/file.jpg");
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers["X-nonsense-1"], undefined);
            assert.strictEqual(res.headers["X-nonsense-2"], undefined);
          });
        });

        describe("works with array of objects", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                headers: [
                  {
                    key: "X-Foo",
                    value: "value1",
                  },
                  {
                    key: "X-Bar",
                    value: "value2",
                  },
                ],
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and return headers', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["x-foo"], "value1");
            assert.strictEqual(response.headers["x-bar"], "value2");
          });

          it('should return the "200" code for the "GET" request to path not in outputFileSystem but not return headers', async () => {
            const res = await req.get("/file.jpg");
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers["x-foo"], undefined);
            assert.strictEqual(res.headers["x-bar"], undefined);
          });
        });

        describe("works with function", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                headers: () => ({
                  "X-nonsense-1": "yes",
                  "X-nonsense-2": "no",
                }),
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and return headers', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["x-nonsense-1"], "yes");
            assert.strictEqual(response.headers["x-nonsense-2"], "no");
          });

          it('should return the "200" code for the "GET" request to path not in outputFileSystem but not return headers', async () => {
            const res = await req.get("/file.jpg");
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers["X-nonsense-1"], undefined);
            assert.strictEqual(res.headers["X-nonsense-2"], undefined);
          });
        });

        describe("works with function returning an array", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                headers: () => [
                  {
                    key: "X-Foo",
                    value: "value1",
                  },
                  {
                    key: "X-Bar",
                    value: "value2",
                  },
                ],
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and return headers', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["x-foo"], "value1");
            assert.strictEqual(response.headers["x-bar"], "value2");
          });

          it('should return the "200" code for the "GET" request to path not in outputFileSystem but not return headers', async () => {
            const res = await req.get("/file.jpg");
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers["x-foo"], undefined);
            assert.strictEqual(res.headers["x-bar"], undefined);
          });
        });

        describe("works with headers function with params", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                headers: (req, res) => {
                  res.setHeader("X-nonsense-1", "yes");
                  res.setHeader("X-nonsense-2", "no");
                },
              },
              {
                setupMiddlewares: (middlewares) => {
                  applyTestMiddleware(name, middlewares);

                  return middlewares;
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and return headers', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["x-nonsense-1"], "yes");
            assert.strictEqual(response.headers["x-nonsense-2"], "no");
          });

          it('should return the "200" code for the "GET" request to path not in outputFileSystem but not return headers', async () => {
            const res = await req.get("/file.jpg");

            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(res.headers["X-nonsense-1"], undefined);
            assert.strictEqual(res.headers["X-nonsense-2"], undefined);
          });
        });
      });

      describe("publicPath option", () => {
        describe('should work with "string" value', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { publicPath: "/public/" },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/public/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });
        });

        describe('should work with "auto" value', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { publicPath: "auto" },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
          });
        });
      });

      describe("serverSideRender option", () => {
        let locals;

        before(async () => {
          const compiler = getCompiler(webpackConfig);

          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { serverSideRender: true },
            {
              setupMiddlewares: (middlewares) => {
                if (name === "koa") {
                  middlewares.push(async (ctx, next) => {
                    locals = ctx.state;

                    ctx.status = 200;

                    await next();
                  });
                } else if (name === "hono") {
                  middlewares.push((c) => {
                    locals = { webpack: c.get("webpack") };

                    return c.body("welcome", 200);
                  });
                } else if (name === "hapi") {
                  middlewares.push({
                    plugin: {
                      name: "myPlugin",
                      version: "1.0.0",
                      register(innerServer) {
                        innerServer.route({
                          method: "GET",
                          path: "/foo/bar",
                          handler(innerReq) {
                            locals = innerReq.raw.res.locals;

                            return "welcome";
                          },
                        });
                      },
                    },
                  });
                } else {
                  middlewares.push((_req, res) => {
                    locals = res.locals;

                    // Express API
                    if (res.sendStatus) {
                      res.sendStatus(200);
                    }
                    // Connect API
                    else {
                      res.statusCode = 200;
                      res.end();
                    }
                  });
                }

                return middlewares;
              },
            },
          );
        });

        after(async () => {
          await close(server, instance);
        });

        it('should return the "200" code for the "GET" request', async () => {
          const response = await req.get("/foo/bar");

          assert.strictEqual(response.statusCode, 200);
          assert.notStrictEqual(locals.webpack.devMiddleware, undefined);
        });
      });

      describe("outputFileSystem option", () => {
        describe("should work with an unspecified value", () => {
          let compiler;

          before(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should use the "memfs" package by default', () => {
            const { Stats: fsStats } = memfs;

            assert.ok(new compiler.outputFileSystem.Stats() instanceof fsStats);
            assert.ok(
              new instance.context.outputFileSystem.Stats() instanceof fsStats,
            );
          });
        });

        describe("should work with the configured value (native fs)", () => {
          let compiler;

          before(async () => {
            compiler = getCompiler(webpackConfig);

            const configuredFs = fs;

            configuredFs.join = path.join.bind(path);
            configuredFs.mkdirp = () => {};

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                outputFileSystem: configuredFs,
              },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should use the configurated output filesystem", () => {
            const { Stats: fsStats } = fs;

            assert.ok(new compiler.outputFileSystem.Stats() instanceof fsStats);
            assert.ok(
              new instance.context.outputFileSystem.Stats() instanceof fsStats,
            );
            assert.ok("join" in compiler.outputFileSystem);
            assert.ok("mkdirp" in compiler.outputFileSystem);
          });
        });

        describe("should work with the configured value (memfs)", () => {
          let compiler;

          before(async () => {
            compiler = getCompiler(webpackConfig);

            const configuredFs = createFsFromVolume(new Volume());

            configuredFs.join = path.join.bind(path);
            configuredFs.mkdirp = () => {};

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                outputFileSystem: configuredFs,
              },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should use the configured output filesystem", () => {
            const { Stats: fsStats } = memfs;

            assert.ok(new compiler.outputFileSystem.Stats() instanceof fsStats);
            assert.ok(
              new instance.context.outputFileSystem.Stats() instanceof fsStats,
            );
            assert.ok("join" in compiler.outputFileSystem);
            assert.ok("mkdirp" in compiler.outputFileSystem);
            assert.ok("mkdirSync" in compiler.outputFileSystem);
          });
        });

        describe("should work with the configured value in multi-compiler mode (native fs)", () => {
          let compiler;

          before(async () => {
            compiler = getCompiler(webpackMultiConfig);

            const configuredFs = fs;

            configuredFs.join = path.join.bind(path);
            configuredFs.mkdirp = () => {};

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                outputFileSystem: configuredFs,
              },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should use configured output filesystems", () => {
            const { Stats: fsStats } = fs;

            for (const childCompiler of compiler.compilers) {
              assert.ok(
                new childCompiler.outputFileSystem.Stats() instanceof fsStats,
              );
              assert.ok("join" in childCompiler.outputFileSystem);
              assert.ok("mkdirp" in childCompiler.outputFileSystem);
            }

            assert.ok(
              new instance.context.outputFileSystem.Stats() instanceof fsStats,
            );
            assert.ok("join" in instance.context.outputFileSystem);
            assert.ok("mkdirp" in instance.context.outputFileSystem);
          });
        });
      });

      describe("index option", () => {
        describe('should work with "false" value', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { index: false, publicPath: "/" },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "404" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
            assert.deepStrictEqual(
              response.headers["content-type"],
              get404ContentTypeHeader(name),
            );
          });

          it('should return the "200" code for the "GET" request to the "index.html" file', async () => {
            const response = await req.get("/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with "true" value', () => {
          before(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { index: true, publicPath: "/" },
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });

          it('should return the "200" code for the "GET" request to the public path #2', async () => {
            const response = await req.get("/index.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with "string" value', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                index: "default.html",
                publicPath: "/",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "default.html"),
              "hello",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with "string" value with a custom extension', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                index: "index.custom",
                publicPath: "/",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.custom"),
              "hello",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
          });
        });

        describe('should work with "string" value with a custom extension and defined a custom MIME type', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                index: "index.mycustom",
                mimeTypes: {
                  mycustom: "text/html",
                },
                publicPath: "/",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "index.mycustom"),
              "hello",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
          });
        });

        describe('should work with "string" value without an extension', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { index: "noextension" },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "noextension"),
              "hello",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 200);
          });
        });

        describe('should work with "string" value but the "index" option is a directory', () => {
          before(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                index: "custom.html",
                publicPath: "/",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.mkdirSync(
              path.resolve(outputPath, "custom.html"),
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it('should return the "404" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });

        describe("should not handle request when index is neither a file nor a directory", () => {
          let compiler;
          let isDirectory;

          before(async () => {
            compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                index: "default.html",
                publicPath: "/",
              },
            );

            isDirectory = mock.method(
              instance.context.outputFileSystem,
              "statSync",
              () => ({
                isFile: () => false,
                isDirectory: () => false,
              }),
            );
          });

          after(async () => {
            isDirectory.mock.restore();

            await close(server, instance);
          });

          it('should return the "404" code for the "GET" request to the public path', async () => {
            const response = await req.get("/");

            assert.strictEqual(response.statusCode, 404);
          });
        });
      });

      describe("modifyResponseData option", () => {
        describe("should work", () => {
          let compiler;

          before(async () => {
            const outputPath = path.resolve(
              __dirname,
              "./outputs/modify-response-data",
            );

            compiler = getCompiler({
              ...webpackConfig,
              output: {
                filename: "bundle.js",
                path: outputPath,
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                modifyResponseData: () => {
                  const result = Buffer.from("test");

                  return { data: result, byteLength: result.length };
                },
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.html"),
              "welcome",
            );
          });

          after(async () => {
            await close(server, instance);
          });

          it("should modify file", async () => {
            const response = await req.get("/file.html");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-type"],
              "text/html; charset=utf-8",
            );
            assert.strictEqual(response.text, "test");
          });
        });
      });

      describe("etag", () => {
        describe("should work and generate weak etag", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "weak",
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and set weak etag', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.strictEqual(response.headers.etag.startsWith("W/"), true);
          });

          it('should return the "304" code for the "GET" request to the bundle file with etag and "if-none-match" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/bundle.js")
              .set("if-none-match", response1.headers.etag);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(response2.headers.etag, undefined);
            assert.strictEqual(response2.headers.etag.startsWith("W/"), true);

            const response3 = await req
              .get("/bundle.js")
              .set("if-none-match", `${response1.headers.etag}, test`);

            assert.strictEqual(response3.statusCode, 304);
            assert.notStrictEqual(response3.headers.etag, undefined);
            assert.strictEqual(response3.headers.etag.startsWith("W/"), true);

            const response4 = await req
              .get("/bundle.js")
              .set("if-none-match", "*");

            assert.strictEqual(response4.statusCode, 304);
            assert.notStrictEqual(response4.headers.etag, undefined);
            assert.strictEqual(response4.headers.etag.startsWith("W/"), true);

            const response5 = await req
              .get("/bundle.js")
              .set("if-none-match", "test");

            assert.strictEqual(response5.statusCode, 200);
            assert.notStrictEqual(response5.headers.etag, undefined);
            assert.strictEqual(response5.headers.etag.startsWith("W/"), true);
          });

          it('should return the "200" code for the "GET" request to the bundle file with etag and "if-match" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/bundle.js")
              .set("if-match", response1.headers.etag);

            assert.strictEqual(response2.statusCode, 200);
            assert.notStrictEqual(response2.headers.etag, undefined);
            assert.strictEqual(response2.headers.etag.startsWith("W/"), true);

            const response3 = await req
              .get("/bundle.js")
              .set("if-match", `${response1.headers.etag}, foo`);

            assert.strictEqual(response3.statusCode, 200);
            assert.notStrictEqual(response3.headers.etag, undefined);
            assert.strictEqual(response3.headers.etag.startsWith("W/"), true);

            const response4 = await req.get("/bundle.js").set("if-match", "*");

            assert.strictEqual(response4.statusCode, 200);
            assert.notStrictEqual(response4.headers.etag, undefined);
            assert.strictEqual(response4.headers.etag.startsWith("W/"), true);

            const response5 = await req
              .get("/bundle.js")
              .set("if-match", "test");

            assert.strictEqual(response5.statusCode, 412);
          });

          it('should return the "412" code for the "GET" request to the bundle file with etag and wrong "if-match" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/bundle.js")
              .set("if-match", "test");

            assert.strictEqual(response2.statusCode, 412);
          });

          it('should return the "200" code for the "GET" request to the bundle file with etag and "if-match" and "cache-control: no-cache" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(response1.headers.etag, undefined);
            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/bundle.js")
              .set("if-match", response1.headers.etag)
              .set("Cache-Control", "no-cache");

            assert.strictEqual(response2.statusCode, 200);
            assert.notStrictEqual(response2.headers.etag, undefined);
            assert.strictEqual(response2.headers.etag.startsWith("W/"), true);
          });

          it('should return the "206" code for the "GET" request with the valid range header and "if-range" header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("if-range", '"test"')
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.strictEqual(response.headers.etag.startsWith("W/"), true);
          });

          it('should return the "200" code for the "GET" request with the valid range header and a weak "if-range" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.headers.etag.startsWith("W/"), true);

            const response2 = await req
              .get("/bundle.js")
              .set("if-range", response1.headers.etag)
              .set("Range", "bytes=0-9");

            assert.strictEqual(response2.statusCode, 200);
            assert.strictEqual(response2.text, response1.text);
          });
        });

        describe("should work and generate strong etag", () => {
          beforeEach(async () => {
            const outputPath = path.resolve(__dirname, "./outputs/basic");
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "strong",
              },
            );

            instance.context.outputFileSystem.mkdirSync(outputPath, {
              recursive: true,
            });
            instance.context.outputFileSystem.writeFileSync(
              path.resolve(outputPath, "file.txt"),
              "",
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and set strong etag', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.match(
              response.headers.etag,
              /[0-9a-f]{1,}-[0-9a-z+/=]{27}/i,
            );
          });

          it('should return the "200" code for the "GET" request to the file.txt and set strong etag on empty file', async () => {
            const response = await req.get("/file.txt");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.match(
              response.headers.etag,
              /[0-9a-f]{1,}-[0-9a-z+/=]{27}/i,
            );
          });

          it('should return the "200" code for the "GET" request with the valid range header and wrong "If-Range" header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(response.headers["content-length"], "501");
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.strictEqual(response.text.length, 501);
            assert.notStrictEqual(response.headers.etag, undefined);

            const response1 = await req
              .get("/bundle.js")
              .set("If-Range", '"test')
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response1.statusCode, 200);
          });

          it('should return the "206" code only for the "GET" request with an exact strong "if-range" header', async () => {
            const response1 = await req.get("/bundle.js");
            const { etag } = response1.headers;

            const response2 = await req
              .get("/bundle.js")
              .set("If-Range", etag)
              .set("Range", "bytes=0-9");

            assert.strictEqual(response2.statusCode, 206);
            assert.strictEqual(response2.text, response1.text.slice(0, 10));

            const response3 = await req
              .get("/bundle.js")
              .set("If-Range", `W/${etag}`)
              .set("Range", "bytes=0-9");

            assert.strictEqual(response3.statusCode, 200);
            assert.strictEqual(response3.text, response1.text);

            const response4 = await req
              .get("/bundle.js")
              .set("If-Range", `"other", ${etag}`)
              .set("Range", "bytes=0-9");

            assert.strictEqual(response4.statusCode, 200);
          });

          it('should return the "200" code for the "GET" request with multiple ranges and a stale "If-Range" header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("If-Range", '"stale"')
              .set("Range", "bytes=0-9,20-29");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
          });

          it('should return the "200" code and the whole file for more than 200 copies of one range with a strong etag', async () => {
            // The etag reads what the response is going to send: the range, were
            // the cap applied after it, and that range would go out as the file.
            const whole = await req.get("/bundle.js");
            const response = await req
              .get("/bundle.js")
              .set(
                "Range",
                `bytes=${Array.from({ length: 201 }, () => "0-9").join(",")}`,
              );

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(
              response.headers["content-length"],
              whole.headers["content-length"],
            );
            assert.strictEqual(response.headers.etag, whole.headers.etag);
          });

          it('should return the "206" code and a "multipart/byteranges" body cut from the file read for the etag', async () => {
            const response = await rawBody(
              req.get("/bundle.js").set("Range", "bytes=0-9,20-29"),
            );

            assert.strictEqual(response.statusCode, 206);
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.strictEqual(
              response.headers["content-length"],
              String(response.body.byteLength),
            );

            const parts = parseByteranges(
              response.body,
              response.headers["content-type"],
            );

            const ranges = parts.map((part) => part.headers["content-range"]);

            assert.strictEqual(ranges.length, 2);
            assert.match(ranges[0], /^bytes 0-9\/\d+$/);
            assert.match(ranges[1], /^bytes 20-29\/\d+$/);
            assert.deepStrictEqual(
              parts.map((part) => part.body.length),
              [10, 10],
            );
          });
        });

        describe("should work and generate strong etag without createReadStream", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "strong",
              },
            );

            instance.context.outputFileSystem.createReadStream = null;
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and set weak etag', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers.etag, undefined);
            assert.match(
              response.headers.etag,
              /[0-9a-f]{1,}-[0-9a-z+/=]{27}/i,
            );
          });

          it('should return the "206" code and a "multipart/byteranges" body read without a stream', async () => {
            const response = await rawBody(
              req.get("/bundle.js").set("Range", "bytes=0-9,20-29"),
            );

            assert.strictEqual(response.statusCode, 206);
            assert.strictEqual(
              response.headers["content-length"],
              String(response.body.byteLength),
            );
            assert.deepStrictEqual(
              parseByteranges(
                response.body,
                response.headers["content-type"],
              ).map((part) => part.body.length),
              [10, 10],
            );
          });
        });

        describe("should work and without etag generation and `if-none-match` header", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and `if-none-match` header without etag', async () => {
            const response = await req
              .get("/bundle.js")
              .set("if-none-match", "etag");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers.etag, undefined);
          });

          it('should return the "200" code for the "GET" request with "if-match: *" header without etag', async () => {
            const response = await req.get("/bundle.js").set("if-match", "*");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers.etag, undefined);

            const response1 = await req
              .get("/bundle.js")
              .set("if-match", '"test"');

            assert.strictEqual(response1.statusCode, 412);
          });

          it('should return the "200" code for the "GET" request with "if-unmodified-since" header without "Last-Modified"', async () => {
            const response = await req
              .get("/bundle.js")
              .set("if-unmodified-since", new Date(1000).toUTCString());

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["last-modified"], undefined);
          });

          it('should return the "200" code for the "GET" request with the valid range header and "if-range" header without validators', async () => {
            const response = await req
              .get("/bundle.js")
              .set("if-range", '"test"')
              .set("Range", "bytes=0-9");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers.etag, undefined);

            const response1 = await req
              .get("/bundle.js")
              .set("if-range", new Date().toUTCString())
              .set("Range", "bytes=0-9");

            assert.strictEqual(response1.statusCode, 200);
            assert.strictEqual(response1.headers["last-modified"], undefined);
          });
        });
      });

      describe("lastModified", () => {
        describe("should work and generate Last-Modified header", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                lastModified: true,
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and set "Last-Modified"', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["last-modified"], undefined);
          });

          it('should return the "304" code for the "GET" request to the bundle file with "Last-Modified" and "if-modified-since" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/bundle.js")
              .set("if-modified-since", response1.headers["last-modified"]);

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );

            const response3 = await req
              .get("/bundle.js")
              .set(
                "if-modified-since",
                new Date(
                  parseHttpDate(response1.headers["last-modified"]) - 1000,
                ).toUTCString(),
              );

            assert.strictEqual(response3.statusCode, 200);
            assert.notStrictEqual(
              response3.headers["last-modified"],
              undefined,
            );
          });

          it('should return the "200" code for the "GET" request to the bundle file with "Last-Modified" and "if-unmodified-since" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/bundle.js")
              .set("if-unmodified-since", response1.headers["last-modified"]);

            assert.strictEqual(response2.statusCode, 200);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );

            const response3 = await req
              .get("/bundle.js")
              .set("if-unmodified-since", "Fri, 29 Mar 2020 10:25:50 GMT");

            assert.strictEqual(response3.statusCode, 412);
          });

          it('should return the "412" code for the "GET" request to the bundle file with etag and "if-unmodified-since" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/bundle.js")
              .set(
                "if-unmodified-since",
                new Date(
                  parseHttpDate(response1.headers["last-modified"]) - 1000,
                ).toUTCString(),
              );

            assert.strictEqual(response2.statusCode, 412);
          });

          it('should return the "200" code for the "GET" request to the bundle file with etag and "if-match" and "cache-control: no-cache" header', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );

            const response2 = await req
              .get("/bundle.js")
              .set("if-unmodified-since", response1.headers["last-modified"])
              .set("Cache-Control", "no-cache");

            assert.strictEqual(response2.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );
          });

          it('should return the "200" code for the "GET" request with the valid range header and old "if-range" header', async () => {
            const response = await req
              .get("/bundle.js")
              .set("if-range", new Date(1000).toUTCString())
              .set("Range", "bytes=3000-3500");

            assert.strictEqual(response.statusCode, 200);
            assert.deepStrictEqual(
              response.headers["content-type"],
              getContentTypeHeader(),
            );
            assert.notStrictEqual(response.headers["last-modified"], undefined);
          });

          it('should return the "206" code only for the "GET" request with an exact "if-range" date', async () => {
            const response1 = await req.get("/bundle.js");
            const lastModified = response1.headers["last-modified"];

            const response2 = await req
              .get("/bundle.js")
              .set("if-range", lastModified)
              .set("Range", "bytes=0-9");

            assert.strictEqual(response2.statusCode, 206);
            assert.strictEqual(response2.text, response1.text.slice(0, 10));

            const response3 = await req
              .get("/bundle.js")
              .set(
                "if-range",
                new Date(parseHttpDate(lastModified) + 1000).toUTCString(),
              )
              .set("Range", "bytes=0-9");

            assert.strictEqual(response3.statusCode, 200);
            assert.strictEqual(response3.text, response1.text);
          });
        });

        describe('should work and prefer "if-match" and "if-none-match"', () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                etag: "weak",
                lastModified: true,
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "304" code for the "GET" request to the bundle file and prefer "if-match" over "if-unmodified-since"', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );
            assert.notStrictEqual(response1.headers.etag, undefined);

            const response2 = await req
              .get("/bundle.js")
              .set("if-match", response1.headers.etag)
              .set(
                "if-unmodified-since",
                new Date(
                  parseHttpDate(response1.headers["last-modified"]) - 1000,
                ).toUTCString(),
              );

            assert.strictEqual(response2.statusCode, 200);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );
            assert.notStrictEqual(response2.headers.etag, undefined);
          });

          it('should return the "304" code for the "GET" request to the bundle file and prefer "if-none-match" over "if-modified-since"', async () => {
            const response1 = await req.get("/bundle.js");

            assert.strictEqual(response1.statusCode, 200);
            assert.notStrictEqual(
              response1.headers["last-modified"],
              undefined,
            );
            assert.notStrictEqual(response1.headers.etag, undefined);

            const response2 = await req
              .get("/bundle.js")
              .set("if-none-match", response1.headers.etag)
              .set(
                "if-modified-since",
                new Date(
                  parseHttpDate(response1.headers["last-modified"]) - 1000,
                ).toUTCString(),
              );

            assert.strictEqual(response2.statusCode, 304);
            assert.notStrictEqual(
              response2.headers["last-modified"],
              undefined,
            );
            assert.notStrictEqual(response2.headers.etag, undefined);
          });
        });
      });

      describe("cacheControl", () => {
        describe("should work and don't generate `Cache-Control` header by default", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["cache-control"], undefined);
          });
        });

        describe("should work and generate `Cache-Control` header when it is `true`", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheControl: true },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is a number", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheControl: 100000 },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=100",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is a string", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheControl: "max-age=123456" },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "max-age=123456",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is an object with max-age and immutable", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                cacheControl: {
                  maxAge: 100000,
                  immutable: true,
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=100, immutable",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is an object without max-age, but with immutable", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                cacheControl: {
                  immutable: true,
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is an object with max-age, but without immutable", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                cacheControl: {
                  maxAge: 100000,
                },
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=100",
            );
          });
        });

        describe("should work and generate `Cache-Control` header when it is an object without max-age and immutable", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfig);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              {
                cacheControl: {},
              },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/bundle.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000",
            );
          });
        });
      });

      describe("cacheImmutable", () => {
        describe("should work and generate `Cache-Control` header for immutable assets with publicPath", () => {
          beforeEach(async () => {
            const compiler = getCompiler(webpackConfigImmutable);

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/static/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["cache-control"], undefined);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header', async () => {
            const response = await req.get("/static/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should work and generate `Cache-Control` header for immutable assets without publicPath", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: true },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["cache-control"], undefined);
          });

          it('should return the "200" code for the "GET" request to the bundle file and `Cache-Control` header', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should work and generate `Cache-Control` header for immutable assets and take preference over the `cacheControl` option", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: true, cacheControl: 1000000 },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=1000",
            );
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header #2', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should not generate `Cache-Control` header for immutable assets when cacheImmutable is false", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["cache-control"], undefined);
          });

          it('should return the "200" code for the "GET" request to the immutable asset and don\'t generate `Cache-Control` header', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.strictEqual(response.headers["cache-control"], undefined);
          });
        });

        describe("should use cacheControl option when cacheImmutable is false even for immutable assets", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: 1000000 },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl option', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=1000",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl option (not immutable)', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=1000",
            );
          });
        });

        describe("should use cacheControl string option when cacheImmutable is false", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: "max-age=500" },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl string option without immutable', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "max-age=500",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl string option without immutable', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "max-age=500",
            );
          });
        });

        describe("should use cacheControl object option when cacheImmutable is false", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: { maxAge: 2000000 } },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl object option without immutable', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=2000",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl object option without immutable', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=2000",
            );
          });
        });

        describe("should use cacheControl object option (with only immutable: true) when cacheImmutable is false, and add 'immutable' to Cache-Control header", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: { immutable: true } },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl object option without immutable', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl object option without immutable', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should use cacheControl object option with explicit immutable false", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheControl: { maxAge: 3000000, immutable: false } },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header without immutable when explicitly set to false', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=3000",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header without immutable when explicitly set to false', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000, immutable",
            );
          });
        });

        describe("should use cacheControl boolean option when cacheImmutable is false", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: true },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl boolean option without immutable', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl boolean option without immutable', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=31536000",
            );
          });
        });

        describe("should use cacheControl number option when cacheImmutable is false without immutable", () => {
          beforeEach(async () => {
            const compiler = getCompiler({
              ...webpackConfigImmutable,
              output: {
                path: path.resolve(__dirname, "./outputs/basic"),
              },
            });

            [server, req, instance] = await frameworkFactory(
              name,
              framework,
              compiler,
              { cacheImmutable: false, cacheControl: 5000000 },
            );
          });

          afterEach(async () => {
            await close(server, instance);
          });

          it('should return the "200" code for the "GET" request to the bundle file and generate `Cache-Control` header from cacheControl number option without immutable', async () => {
            const response = await req.get("/main.js");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=5000",
            );
          });

          it('should return the "200" code for the "GET" request to the immutable asset and generate `Cache-Control` header from cacheControl number option without immutable', async () => {
            const response = await req.get("/6076fc274f403ebb2d09.svg");

            assert.strictEqual(response.statusCode, 200);
            assert.notStrictEqual(response.headers["cache-control"], undefined);
            assert.strictEqual(
              response.headers["cache-control"],
              "public, max-age=5000",
            );
          });
        });
      });
    });

    describe("hot", () => {
      let instance;
      let server;
      let req;

      afterEach(async () => {
        await close(server, instance);
      });

      it("serves SSE on the default hot path", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        const res = await readSseHandshake(req.get("/__webpack_hmr"));

        assert.strictEqual(res.status, 200);
        assert.match(res.headers["content-type"], /text\/event-stream/);
        assert.strictEqual(
          res.headers["cache-control"],
          "no-cache, no-transform",
        );
        assert.strictEqual(res.headers["x-accel-buffering"], "no");
      });

      it("respects a custom hot path", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          {
            hot: { path: "/__custom_hmr" },
          },
        );

        const res = await readSseHandshake(req.get("/__custom_hmr"));

        assert.strictEqual(res.status, 200);
        assert.match(res.headers["content-type"], /text\/event-stream/);
      });

      it("does not intercept non-hot requests", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        const response = await req.get("/bundle.js");

        assert.strictEqual(response.statusCode, 200);
        assert.doesNotMatch(
          response.headers["content-type"] || "",
          /text\/event-stream/,
        );
      });

      it("does not open a stream for a HEAD request to the hot path", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        // A HEAD request cannot read a body: intercepting it would hand it one
        // and leave the connection hanging. It falls through to the middleware,
        // which has nothing to serve at that path.
        const response = await req.head("/__webpack_hmr");

        assert.doesNotMatch(
          response.headers["content-type"] || "",
          /text\/event-stream/,
        );
      });

      if (name === "hono") {
        it("replaces headers left by earlier middleware on the SSE handshake", async () => {
          const compiler = getCompiler(webpackConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
            {
              setupMiddlewares: (middlewares) => [
                async (c, next) => {
                  c.res.headers.set("Cache-Control", "max-age=100");
                  await next();
                },
                ...middlewares,
              ],
            },
          );

          const res = await readSseHandshake(req.get("/__webpack_hmr"));

          // writeHead must replace the pre-set value, not append to it
          // ("max-age=100, no-cache, no-transform").
          assert.strictEqual(
            res.headers["cache-control"],
            "no-cache, no-transform",
          );
        });
      }

      it("routes SSE handshake errors to the framework error handler", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        instance.context.hot.handle = () => {
          throw new Error("handshake failed");
        };

        const response = await req.get("/__webpack_hmr");

        assert.strictEqual(response.statusCode, 500);
      });

      it("does not hang hot requests made after instance.close()", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        await waitUntilValid(instance);
        await new Promise((resolve) => {
          instance.close(resolve);
        });

        // The SSE intercept is detached, so the request must get a regular
        // (non-stream) response instead of hanging forever.
        const response = await req.get("/__webpack_hmr");

        assert.doesNotMatch(
          response.headers["content-type"] || "",
          /text\/event-stream/,
        );
      });

      it("does not intercept the default hot path when hot is disabled", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          {},
        );

        const response = await req.get("/__webpack_hmr");

        assert.doesNotMatch(
          response.headers["content-type"] || "",
          /text\/event-stream/,
        );
      });

      it("works with MultiCompiler", async () => {
        const compiler = getCompiler(webpackMultiConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        const res = await readSseHandshake(req.get("/__webpack_hmr"));

        assert.strictEqual(res.status, 200);
        assert.match(res.headers["content-type"], /text\/event-stream/);
      });

      // The endpoint used to answer every request with
      // `Access-Control-Allow-Origin: *`, inherited from
      // `webpack-hot-middleware`. A payload carries a build's module paths and
      // the source frames webpack puts in a parse error, so that grant let any
      // site the developer had open read their source. Each framework gets its
      // own `writeHead`, so each one is asked.
      // The endpoint has always answered every request with
      // `Access-Control-Allow-Origin: *`, and narrowing that would stop a page
      // served from another origin reading its own build — so the default stays
      // as it shipped and `cors` is how you narrow it.
      // TODO in the next major release this becomes the local origins.
      it("grants every origin by default, as it did before the option", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: true },
        );

        const res = await readSseHandshake(
          req.get("/__webpack_hmr").set("Origin", "https://evil.example"),
        );

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers["access-control-allow-origin"], "*");
      });

      it("grants a local origin when narrowed to them", async () => {
        // A page on another port of the same machine, which is the one
        // cross-origin case that is normal in development.
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: { cors: CORS_LOCAL_ORIGINS } },
        );

        const res = await readSseHandshake(
          req.get("/__webpack_hmr").set("Origin", "http://localhost:3000"),
        );

        assert.strictEqual(
          res.headers["access-control-allow-origin"],
          "http://localhost:3000",
        );
        assert.strictEqual(res.headers.vary, "Origin");
      });

      it("sends a permissive CORS header when every origin is granted", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: { cors: true } },
        );

        const res = await readSseHandshake(
          req.get("/__webpack_hmr").set("Origin", "https://evil.example"),
        );

        assert.strictEqual(res.headers["access-control-allow-origin"], "*");
      });

      it("grants nothing at all when cors is off", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: { cors: false } },
        );

        const res = await readSseHandshake(
          req.get("/__webpack_hmr").set("Origin", "http://localhost:3000"),
        );

        assert.strictEqual(res.status, 200);
        assert.strictEqual(
          res.headers["access-control-allow-origin"],
          undefined,
        );
      });

      it("echoes an origin the grant names", async () => {
        const compiler = getCompiler(webpackConfig);
        [server, req, instance] = await frameworkFactory(
          name,
          framework,
          compiler,
          { hot: { cors: ["https://app.test"] } },
        );

        const res = await readSseHandshake(
          req.get("/__webpack_hmr").set("Origin", "https://app.test"),
        );

        assert.strictEqual(
          res.headers["access-control-allow-origin"],
          "https://app.test",
        );
        assert.strictEqual(res.headers.vary, "Origin");
      });

      describe("SSE payload", () => {
        it("sends a sync event with the build hash to a client connecting after a build", async () => {
          const compiler = getCompiler(webpackConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          await waitUntilValid(instance);

          const events = await readSseEvents(server, "/__webpack_hmr");
          const sync = events.find((event) => event.action === "sync");

          assert.notStrictEqual(sync, undefined);
          assert.strictEqual(typeof sync.hash, "string");
          assert.deepStrictEqual(sync.errors, []);
        });

        it("drops warnings from the payload when the stats option does", async () => {
          const compiler = getCompiler(webpackWarningConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true, stats: "errors-only" },
          );

          await waitUntilValid(instance);

          const events = await readSseEvents(server, "/__webpack_hmr");
          const sync = events.find((event) => event.action === "sync");

          // One option decides what a build reports, in the terminal and here.
          assert.notStrictEqual(sync, undefined);
          assert.deepStrictEqual(sync.warnings, []);
        });

        it("keeps warnings in the payload by default", async () => {
          const compiler = getCompiler(webpackWarningConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          await waitUntilValid(instance);

          const events = await readSseEvents(server, "/__webpack_hmr");
          const sync = events.find((event) => event.action === "sync");

          assert.notStrictEqual(sync, undefined);
          assert.ok(sync.warnings.length > 0);
        });

        it("sends a sync event per compilation for a MultiCompiler", async () => {
          const compiler = getCompiler(webpackMultiConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          await waitUntilValid(instance);

          const events = await readSseEvents(server, "/__webpack_hmr");
          const syncs = events.filter((event) => event.action === "sync");

          assert.strictEqual(syncs.length, webpackMultiConfig.length);
          for (const sync of syncs) {
            assert.strictEqual(typeof sync.hash, "string");
          }
        });

        it("publishes built only for the changed bundle of a MultiCompiler", async () => {
          // Real watch scenario: two compilers, only one source file changes.

          const srcDir = fs.mkdtempSync(
            path.join(fs.realpathSync.native(os.tmpdir()), "wdm-hot-multi-"),
          );
          const appEntry = path.join(srcDir, "app.js");
          const adminEntry = path.join(srcDir, "admin.js");

          fs.writeFileSync(appEntry, "console.log('app v1');");
          fs.writeFileSync(adminEntry, "console.log('admin v1');");

          const compiler = getCompiler([
            {
              mode: "development",
              name: "app",
              entry: appEntry,
              output: {
                filename: "bundle.js",
                path: path.resolve(__dirname, "./outputs/hot-multi-app"),
              },
            },
            {
              mode: "development",
              name: "admin",
              entry: adminEntry,
              output: {
                filename: "bundle.js",
                path: path.resolve(__dirname, "./outputs/hot-multi-admin"),
              },
            },
          ]);

          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          try {
            await waitUntilValid(instance);

            const pending = readSseEvents(server, "/__webpack_hmr", 3000);
            // Change only the "admin" source once the client is listening.
            setTimeout(() => {
              fs.writeFileSync(adminEntry, "console.log('admin v2');");
            }, 300);
            const events = await pending;

            const buildingIndex = events.findIndex(
              (event) => event.action === "building",
            );

            assert.ok(buildingIndex > -1);

            const afterRebuild = events.slice(buildingIndex + 1);

            assert.strictEqual(
              afterRebuild.some(
                (event) => event.name === "admin" && event.action === "built",
              ),
              true,
            );
            assert.strictEqual(
              afterRebuild.some(
                (event) => event.name === "app" && event.action === "sync",
              ),
              true,
            );
            assert.strictEqual(
              afterRebuild.some(
                (event) => event.name === "app" && event.action === "built",
              ),
              false,
            );
          } finally {
            fs.rmSync(srcDir, { recursive: true, force: true });
          }
        });

        it("streams building and sync events when recompilation does not change the hash", async () => {
          const compiler = getCompiler({ ...webpackConfig, watch: true });
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          await waitUntilValid(instance);

          const pending = readSseEvents(server, "/__webpack_hmr", 2000);
          // Trigger a rebuild once the client is listening.
          setTimeout(() => instance.invalidate(), 150);
          const events = await pending;
          const actions = events.map((event) => event.action);

          assert.ok(actions.includes("building"));
          assert.ok(actions.filter((action) => action === "sync").length >= 2);
          assert.ok(!actions.includes("built"));
        });

        it("broadcasts to every connected client", async () => {
          const compiler = getCompiler(webpackConfig);
          [server, req, instance] = await frameworkFactory(
            name,
            framework,
            compiler,
            { hot: true },
          );

          await waitUntilValid(instance);

          const [first, second] = await Promise.all([
            readSseEvents(server, "/__webpack_hmr"),
            readSseEvents(server, "/__webpack_hmr"),
          ]);

          assert.strictEqual(
            first.some((event) => event.action === "sync"),
            true,
          );
          assert.strictEqual(
            second.some((event) => event.action === "sync"),
            true,
          );
        });
      });
    });
  });
}
