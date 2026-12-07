// The server side of `scripts/benchmark/index.mjs`: the middleware from the
// checkout given as the first argument, used as a plugin and serving a fixed set of files from
// webpack's in-memory file system. Its CPU time is measured on its own, apart
// from the client making the requests.
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [root, optionsJson = "{}"] = process.argv.slice(2);
const require = createRequire(path.join(path.resolve(root), "package.json"));
// webpack is the same for every checkout compared: this one's.
const ownRequire = createRequire(import.meta.url);
const webpack = ownRequire("webpack");

// eslint-disable-next-line import-x/no-unresolved -- relative to `root`
const middleware = require("./src/index.js");

const outputPath = "/benchmark";
const fixtures = fileURLToPath(new URL("../../test/fixtures", import.meta.url));

const compiler = webpack({
  mode: "development",
  context: fixtures,
  entry: "./foo.js",
  // Hashed, so webpack marks the bundle immutable, as `cache.immutable` needs.
  output: { path: outputPath, filename: "[name].[contenthash:8].js" },
  infrastructureLogging: { level: "none" },
  stats: "none",
});
// As a plugin, the way webpack-cli and webpack-dev-server use it: the host owns
// `compiler.watch()` and the stats, and the middleware only serves the output.
const instance = middleware(compiler, JSON.parse(optionsJson), true);
const watching = compiler.watch({}, (error) => {
  if (error) {
    throw error;
  }
});
const server = http.createServer((req, res) => {
  instance(req, res, () => {
    res.statusCode = 404;
    res.end();
  });
});

/** @type {NodeJS.CpuUsage | undefined} */
let cpuAtStart;

server.listen(0, "127.0.0.1", () => {
  instance.waitUntilValid((stats) => {
    const ofs = instance.context.outputFileSystem;

    for (const [name, size] of [
      ["1kb.js", 1024],
      ["50kb.js", 50 * 1024],
      ["500kb.js", 500 * 1024],
    ]) {
      ofs.writeFileSync(
        path.posix.join(outputPath, name),
        Buffer.alloc(size, 97),
      );
    }

    const [bundle] = [
      .../** @type {import("webpack").Stats} */ (stats).compilation.assetsInfo,
    ].find(([, info]) => info.immutable) || [""];

    process.send({
      port: /** @type {import("node:net").AddressInfo} */ (server.address())
        .port,
      immutable: `/${bundle}`,
    });
  });
});

process.on("message", (message) => {
  if (message === "start") {
    cpuAtStart = process.cpuUsage();
    process.send("started");
  } else if (message === "stop") {
    const { user, system } = process.cpuUsage(cpuAtStart);

    process.send({
      cpu: (user + system) / 1000,
      rss: process.memoryUsage().rss,
    });
  } else if (message === "close") {
    // The host's watching, not `instance.close()`: in plugin mode the
    // middleware has none of its own to close.
    watching.close(() => {
      server.close();
      process.disconnect();
    });
  }
});
