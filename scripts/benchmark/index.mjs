// How many requests the middleware answers per second, and how much server
// CPU each one takes, for the kinds of requests a dev server gets.
//
//   node scripts/benchmark/index.mjs                    this checkout alone
//   node scripts/benchmark/index.mjs --base ../main     compared with another
//
// Options:
//   --base <dir>        a checkout to compare with, e.g. the base branch
//   --rounds <n>        rounds per checkout, the median is reported (default 5)
//   --quick             a few requests and one round, to check that it runs
//   --markdown <file>   also write the report there
//   --json <file>       also write the raw results there
//
// Every scenario is served by a fresh server process, so only that process's
// CPU time is counted and no scenario pays for another. The checkouts take
// turns, in an order that flips every round, so a machine that slows down or
// speeds up does not favour one of them.
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// eslint-disable-next-line jsdoc/reject-any-type
/** @typedef {any} EXPECTED_ANY */

// The bundle, named with its content hash: the one file `cache.immutable`
// applies to.
const IMMUTABLE = "<immutable>";

export const MARKER = "<!-- webpack-dev-middleware-benchmark -->";

const CONCURRENCY = 16;

/**
 * @typedef {object} Scenario
 * @property {string} name what is measured
 * @property {string} path requested path, or `IMMUTABLE` for the bundle webpack marks immutable
 * @property {number} requests how many are measured
 * @property {string=} method request method
 * @property {Record<string, string>=} headers request headers
 * @property {number=} status the status every response must have
 * @property {("if-none-match" | "if-modified-since")=} conditional the header to send back the validator of a first response in: its `ETag`, or its `Last-Modified`
 * @property {Record<string, string | true>=} expectHeaders headers every `200` must have, with this value or any: an option that is not applied fails rather than measures nothing
 * @property {Record<string, EXPECTED_ANY>=} options middleware options
 */

/** @type {Scenario[]} */
export const SCENARIOS = [
  { name: "GET 1 KB", path: "/1kb.js", requests: 20000 },
  { name: "GET 50 KB", path: "/50kb.js", requests: 20000 },
  { name: "GET 500 KB (streamed)", path: "/500kb.js", requests: 4000 },
  {
    name: "GET 50 KB, `Range: bytes=0-1023`",
    path: "/50kb.js",
    headers: { range: "bytes=0-1023" },
    status: 206,
    requests: 20000,
  },
  { name: "HEAD 50 KB", path: "/50kb.js", method: "HEAD", requests: 20000 },
  {
    name: "GET a missing file (passed on)",
    path: "/missing.js",
    status: 404,
    requests: 20000,
  },
  // Each cache option, on a full response.
  {
    name: 'GET 50 KB, `etag: "weak"`',
    path: "/50kb.js",
    options: { cache: { etag: "weak" } },
    expectHeaders: { etag: true },
    requests: 20000,
  },
  {
    name: 'GET 50 KB, `etag: "strong"`',
    path: "/50kb.js",
    options: { cache: { etag: "strong" } },
    expectHeaders: { etag: true },
    requests: 20000,
  },
  {
    name: "GET 50 KB, `lastModified: true`",
    path: "/50kb.js",
    options: { cache: { lastModified: true } },
    expectHeaders: { "last-modified": true },
    requests: 20000,
  },
  {
    name: "GET 50 KB, `control: true`",
    path: "/50kb.js",
    options: { cache: { control: true } },
    expectHeaders: { "cache-control": "public, max-age=31536000" },
    requests: 20000,
  },
  {
    name: "GET 50 KB, `control: 60000`",
    path: "/50kb.js",
    options: { cache: { control: 60000 } },
    expectHeaders: { "cache-control": "public, max-age=60" },
    requests: 20000,
  },
  {
    name: 'GET 50 KB, `control: "max-age=123456"`',
    path: "/50kb.js",
    options: { cache: { control: "max-age=123456" } },
    expectHeaders: { "cache-control": "max-age=123456" },
    requests: 20000,
  },
  {
    name: "GET 50 KB, `control: { maxAge: 60000, immutable: true }`",
    path: "/50kb.js",
    options: { cache: { control: { maxAge: 60000, immutable: true } } },
    expectHeaders: { "cache-control": "public, max-age=60, immutable" },
    requests: 20000,
  },
  {
    name: "GET the hashed bundle, `immutable: true`",
    path: IMMUTABLE,
    options: { cache: { immutable: true } },
    expectHeaders: {
      "cache-control": "public, max-age=31536000, immutable",
    },
    requests: 20000,
  },
  {
    name: "GET the hashed bundle, every cache option",
    path: IMMUTABLE,
    options: {
      cache: {
        etag: "strong",
        lastModified: true,
        control: true,
        immutable: true,
      },
    },
    expectHeaders: {
      etag: true,
      "last-modified": true,
      "cache-control": "public, max-age=31536000, immutable",
    },
    requests: 20000,
  },
  // Each way to a `304`, and a client that asks to skip it.
  {
    name: 'GET 50 KB, `etag: "weak"`, `If-None-Match` (304)',
    path: "/50kb.js",
    options: { cache: { etag: "weak" } },
    conditional: "if-none-match",
    status: 304,
    requests: 20000,
  },
  {
    name: 'GET 50 KB, `etag: "strong"`, `If-None-Match` (304)',
    path: "/50kb.js",
    options: { cache: { etag: "strong" } },
    conditional: "if-none-match",
    status: 304,
    requests: 20000,
  },
  {
    name: "GET 50 KB, `lastModified: true`, `If-Modified-Since` (304)",
    path: "/50kb.js",
    options: { cache: { lastModified: true } },
    conditional: "if-modified-since",
    status: 304,
    requests: 20000,
  },
  {
    name: 'GET 50 KB, `etag: "weak"`, `If-None-Match` and `Cache-Control: no-cache` (200)',
    path: "/50kb.js",
    options: { cache: { etag: "weak" } },
    conditional: "if-none-match",
    headers: { "cache-control": "no-cache" },
    expectHeaders: { etag: true },
    requests: 20000,
  },
];

/**
 * What is wrong with a response, if anything: a status other than the one
 * expected, or a header its cache option should have added missing.
 * @param {Scenario} scenario scenario
 * @param {http.IncomingMessage} res response
 * @returns {string | undefined} the problem
 */
function checkResponse(scenario, res) {
  const expected = scenario.status || 200;

  if (res.statusCode !== expected) {
    return `expected ${expected}, got ${res.statusCode}`;
  }

  if (expected !== 200 || !scenario.expectHeaders) {
    return;
  }

  for (const [header, value] of Object.entries(scenario.expectHeaders)) {
    const actual = res.headers[header];

    if (actual === undefined || (value !== true && actual !== value)) {
      return `expected ${header}: ${value === true ? "(any)" : value}, got ${actual}`;
    }
  }
}

/**
 * @param {number} port port
 * @param {http.Agent} agent agent
 * @param {Scenario} scenario scenario
 * @param {Record<string, string>} headers headers
 * @returns {Promise<http.IncomingMessage>} the response, read to its end
 */
function request(port, agent, scenario, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: scenario.path,
        method: scenario.method || "GET",
        agent,
        headers,
      },
      (res) => {
        const problem = checkResponse(scenario, res);

        if (problem) {
          reject(new Error(`${scenario.name}: ${problem}`));
        }

        res.on("error", reject);
        res.on("end", () => resolve(res));
        res.resume();
      },
    );

    req.on("error", reject);
    req.end();
  });
}

/**
 * Send `count` requests, `CONCURRENCY` at a time.
 * @param {number} port port
 * @param {http.Agent} agent agent
 * @param {Scenario} scenario scenario
 * @param {Record<string, string>} headers headers
 * @param {number} count how many
 * @returns {Promise<void>}
 */
async function load(port, agent, scenario, headers, count) {
  let left = count;

  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (left > 0) {
        left--;
        await request(port, agent, scenario, headers);
      }
    }),
  );
}

/**
 * @param {import("node:child_process").ChildProcess} child child
 * @param {unknown} message message
 * @returns {Promise<EXPECTED_ANY>} its answer
 */
function ask(child, message) {
  return new Promise((resolve, reject) => {
    // Assigned once the listeners it removes exist.
    let cleanup = () => {};

    /**
     * @param {unknown} answer answer
     */
    const onMessage = (answer) => {
      cleanup();
      resolve(answer);
    };
    /**
     * @param {Error=} error error
     */
    const onGone = (error) => {
      cleanup();
      reject(
        error instanceof Error
          ? error
          : new Error(`The server exited before answering "${message}"`),
      );
    };
    cleanup = () => {
      child.off("message", onMessage);
      child.off("exit", onGone);
      child.off("disconnect", onGone);
      child.off("error", onGone);
    };

    child.on("message", onMessage);
    child.on("exit", onGone);
    child.on("disconnect", onGone);
    child.on("error", onGone);
    child.send(/** @type {EXPECTED_ANY} */ (message));
  });
}

/**
 * @typedef {object} Measure
 * @property {number} rps requests per second
 * @property {number} cpu server CPU time per request, in microseconds
 * @property {number} rss server resident memory after the scenario, in MB
 */

/**
 * Run scenarios that share middleware options against one checkout.
 * @param {string} root checkout
 * @param {Record<string, EXPECTED_ANY>} options middleware options
 * @param {Scenario[]} scenarios scenarios
 * @param {number} scale share of each scenario's requests to send
 * @returns {Promise<Measure[]>} one measure per scenario
 */
async function measure(root, options, scenarios, scale) {
  const child = fork(
    fileURLToPath(new URL("./server.mjs", import.meta.url)),
    [root, JSON.stringify(options)],
    { stdio: ["ignore", "inherit", "inherit", "ipc"] },
  );
  const failed = new Promise((resolve, reject) => {
    child.once("exit", (code) => {
      reject(new Error(`The server for ${root} exited with ${code}`));
    });
  });
  const { port, immutable } = await Promise.race([
    new Promise((resolve) => {
      child.once("message", resolve);
    }),
    failed,
  ]);
  const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
  /** @type {Measure[]} */
  const results = [];

  try {
    for (const listed of scenarios) {
      const scenario =
        listed.path === IMMUTABLE ? { ...listed, path: immutable } : listed;
      const count = Math.max(Math.round(scenario.requests * scale), 50);
      /** @type {Record<string, string>} */
      const headers = { ...scenario.headers };

      if (scenario.conditional) {
        const first = await request(
          port,
          agent,
          { ...scenario, status: 200 },
          {},
        );
        const validator =
          scenario.conditional === "if-none-match"
            ? first.headers.etag
            : first.headers["last-modified"];

        if (!validator) {
          throw new Error(
            `${scenario.name}: the first response has nothing to send in ${scenario.conditional}`,
          );
        }

        headers[scenario.conditional] = validator;
      }

      // Warm up: the JIT, the caches and the sockets.
      await load(port, agent, scenario, headers, Math.ceil(count / 10));
      await ask(child, "start");

      const started = process.hrtime.bigint();

      await load(port, agent, scenario, headers, count);

      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const { cpu, rss } = await ask(child, "stop");

      results.push({
        rps: count / seconds,
        cpu: (cpu * 1000) / count,
        rss: rss / 1e6,
      });
    }
  } finally {
    agent.destroy();
    child.removeAllListeners("exit");
    if (child.connected) {
      child.send("close");
    }
  }

  return results;
}

/**
 * @param {number[]} values values
 * @returns {number} their median
 */
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * @param {Record<string, string>} roots checkouts by label
 * @param {{ rounds: number, scale: number }} settings settings
 * @returns {Promise<Record<string, Measure[]>>} the median measure of each scenario, by label
 */
export async function run(roots, { rounds, scale }) {
  const labels = Object.keys(roots);
  /** @type {Record<string, Measure[][]>} */
  const all = Object.fromEntries(
    labels.map((label) => [label, SCENARIOS.map(() => [])]),
  );

  for (let round = 0; round < rounds; round++) {
    const order = round % 2 ? [...labels].reverse() : labels;

    for (const [index, scenario] of SCENARIOS.entries()) {
      for (const label of order) {
        // A server of its own for each: what one scenario leaves behind, such
        // as garbage still to collect, is not counted against the next.
        const [result] = await measure(
          roots[label],
          scenario.options || {},
          [scenario],
          scale,
        );

        all[label][index].push(result);
      }
    }
  }

  return Object.fromEntries(
    labels.map((label) => [
      label,
      all[label].map((measures) => ({
        rps: median(measures.map(({ rps }) => rps)),
        cpu: median(measures.map(({ cpu }) => cpu)),
        rss: median(measures.map(({ rss }) => rss)),
      })),
    ]),
  );
}

/**
 * @param {number} before before
 * @param {number} after after
 * @returns {string} the change, in percent
 */
function change(before, after) {
  const percent = ((after - before) / before) * 100;

  return `${percent > 0 ? "+" : ""}${percent.toFixed(0)}%`;
}

/**
 * @param {Record<string, Measure[]>} results results by label
 * @param {{ rounds: number }} settings settings
 * @returns {string} a markdown report
 */
export function report(results, { rounds }) {
  const lines = [MARKER, "## Benchmark", ""];
  const { base, head } = results;

  if (base) {
    lines.push(
      "| Scenario | Requests/s (base → head) | Server CPU per request (base → head) | Memory (RSS) |",
      "| --- | --- | --- | --- |",
    );

    for (const [index, scenario] of SCENARIOS.entries()) {
      const before = base[index];
      const after = head[index];
      // Slower by more than the noise of a shared CI machine.
      const flag = after.rps < before.rps * 0.9 ? " ⚠️" : "";

      lines.push(
        `| ${scenario.name} | ${Math.round(before.rps)} → ${Math.round(after.rps)} (${change(before.rps, after.rps)})${flag} | ${before.cpu.toFixed(1)} → ${after.cpu.toFixed(1)} µs (${change(before.cpu, after.cpu)}) | ${before.rss.toFixed(0)} → ${after.rss.toFixed(0)} MB |`,
      );
    }
  } else {
    lines.push(
      "| Scenario | Requests/s | Server CPU per request | Memory (RSS) |",
      "| --- | --- | --- | --- |",
    );

    for (const [index, scenario] of SCENARIOS.entries()) {
      const { rps, cpu, rss } = head[index];

      lines.push(
        `| ${scenario.name} | ${Math.round(rps)} | ${cpu.toFixed(1)} µs | ${rss.toFixed(0)} MB |`,
      );
    }
  }

  lines.push(
    "",
    `Median of ${rounds} round${rounds === 1 ? "" : "s"}, ${CONCURRENCY} keep-alive connections, files served from webpack's in-memory file system. Node.js ${process.version}, ${os.platform()}, ${os.cpus().length} × ${os.cpus()[0]?.model || "unknown CPU"}.`,
  );

  if (base) {
    lines.push(
      "",
      "Shared CI machines are noisy: changes within about ±10% are not meaningful. ⚠️ marks a scenario at least 10% slower.",
    );
  }

  return `${lines.join("\n")}\n`;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);

if (isMain) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      rounds: { type: "string" },
      quick: { type: "boolean", default: false },
      markdown: { type: "string" },
      json: { type: "string" },
    },
  });
  const rounds = values.quick ? 1 : Number(values.rounds ?? 5);

  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new TypeError(
      `--rounds must be a positive integer, got "${values.rounds}"`,
    );
  }

  const settings = { rounds, scale: values.quick ? 0.01 : 1 };
  /** @type {Record<string, string>} */
  const roots = {};

  if (values.base) {
    roots.base = path.resolve(values.base);
  }

  roots.head = fileURLToPath(new URL("../..", import.meta.url));

  const results = await run(roots, settings);
  const markdown = report(results, settings);

  process.stdout.write(markdown);

  if (values.markdown) {
    writeFileSync(values.markdown, markdown);
  }

  if (values.json) {
    writeFileSync(values.json, `${JSON.stringify(results, null, 2)}\n`);
  }
}
