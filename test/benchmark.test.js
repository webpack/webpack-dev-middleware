import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The request benchmark (`scripts/benchmark/index.mjs`) is run for its report
// on pull requests; this only checks that it still runs, and that every
// scenario gets the responses it expects, with a few requests each.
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

    expect(head).toHaveLength(13);

    for (const { rps, cpu, rss } of head) {
      expect(rps).toBeGreaterThan(0);
      expect(cpu).toBeGreaterThan(0);
      expect(rss).toBeGreaterThan(0);
    }

    expect(report).toMatch(/^<!-- webpack-dev-middleware-benchmark -->/);
    expect(report.match(/^\| GET|^\| HEAD/gm)).toHaveLength(13);
  }, 150000);
});
