import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

// The request benchmark (`scripts/benchmark/index.mjs`) is run for its report
// on pull requests; this only checks that it still runs, and that every
// scenario gets the responses it expects, with a few requests each.
// Kept in step with `SCENARIOS` in the script.
const SCENARIO_COUNT = 19;

describe("benchmark", () => {
  it("measures every scenario", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wdm-benchmark-"));
    const json = path.join(dir, "results.json");
    const markdown = path.join(dir, "report.md");

    await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          path.resolve(__dirname, "../scripts/benchmark/index.mjs"),
          "--quick",
          "--json",
          json,
          "--markdown",
          markdown,
        ],
        { timeout: 120000 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`${error.message}\n${stderr}`));
            return;
          }

          resolve(stdout);
        },
      );
    });

    const { head } = JSON.parse(fs.readFileSync(json, "utf8"));
    const report = fs.readFileSync(markdown, "utf8");

    fs.rmSync(dir, { recursive: true, force: true });

    assert.strictEqual(head.length, SCENARIO_COUNT);

    for (const { rps, cpu, rss } of head) {
      assert.ok(rps > 0);
      assert.ok(cpu > 0);
      assert.ok(rss > 0);
    }

    assert.match(report, /^<!-- webpack-dev-middleware-benchmark -->/);
    assert.strictEqual(
      report.match(/^\| GET|^\| HEAD/gm).length,
      SCENARIO_COUNT,
    );
  }, 150000);
});
