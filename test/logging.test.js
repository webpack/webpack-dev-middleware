import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";

function extractErrorEntry(string) {
  const matches = string.match(/error:\s\D[^:||\n||\r]+/gim);

  return matches === null ? null : matches[0];
}

function stdoutToSnapshot(stdout) {
  let cleanedStdout = stripVTControlCharacters(stdout.trim());

  // Bugs in `strip-ansi`
  cleanedStdout = cleanedStdout.replaceAll("null main ", "main");
  cleanedStdout = cleanedStdout.replaceAll(/(\d+):(\d+)-(\d+) /g, "$1:$2-$3");
  cleanedStdout = cleanedStdout.replaceAll(/> (.+) {2}(.+)/g, "> $1 $2");

  cleanedStdout = cleanedStdout.replaceAll("| ", "|");
  cleanedStdout = cleanedStdout.replaceAll("compiled-for-tests", "");
  cleanedStdout = cleanedStdout.replaceAll(/\d+.\d+ KiB/g, "x KiB");
  cleanedStdout = cleanedStdout.replaceAll(/\d+ bytes/g, "x bytes");
  cleanedStdout = cleanedStdout.replaceAll(/\d+ assets/g, "x assets");

  cleanedStdout = cleanedStdout.replaceAll(/\d+ modules/g, "x modules");
  cleanedStdout = cleanedStdout.replaceAll(/in \d+ ms/g, "in x ms");

  cleanedStdout = cleanedStdout.replace(
    /LOG from .+webpack/s,
    "LOG from xxx\n...\nwebpack",
  );
  cleanedStdout = cleanedStdout.replaceAll(
    /webpack \d+.\d+.\d+/g,
    "webpack x.x.x",
  );
  cleanedStdout = cleanedStdout.replaceAll(/\([0-9a-z]+\)/g, "(xxxx)");

  // webpack@4
  cleanedStdout = cleanedStdout.replaceAll(/Hash: [0-9a-z]+/g, "Hash: xxxx");
  cleanedStdout = cleanedStdout.replaceAll(/Time: \d+ms/g, "Time: Xms");
  cleanedStdout = cleanedStdout.replaceAll(/Built at: .+/g, "Built at: x");
  cleanedStdout = cleanedStdout.replace(/LOG from .+$/s, "LOG from xxx");
  cleanedStdout = cleanedStdout.replaceAll(/  +/g, " ");
  cleanedStdout = cleanedStdout.replaceAll(/^ +/gm, "");
  cleanedStdout = cleanedStdout.replaceAll(/ +$/gm, "");
  cleanedStdout = cleanedStdout.replaceAll("[compared for emit]", "[emitted]");

  return cleanedStdout;
}

function stderrToSnapshot(stderr) {
  const cleanedStderr = stderr.trim();

  const matches = stderr.match(/error:\s\D[^:||\n||\r]+/gim);

  if (matches !== null) {
    return matches[0];
  }

  return cleanedStderr;
}

const runner = path.resolve(__dirname, "./helpers/runner.js");

/**
 * Runs `runner`.
 * @param {string[]} args arguments
 * @param {Record<string, string | boolean>} env environment variables
 * @param {{ canFail?: boolean }=} options `canFail` accepts an unsuccessful exit
 * @returns {{ proc: import("node:child_process").ChildProcess, result: Promise<{ stdout: string, stderr: string }> }} process, and what it printed once it exits
 */
function run(args, env, { canFail = false } = {}) {
  const proc = spawn(process.execPath, [runner, ...args], {
    env: { ...process.env, ...env },
  });
  const output = { stdout: "", stderr: "" };

  for (const name of ["stdout", "stderr"]) {
    proc[name].setEncoding("utf8");
    proc[name].on("data", (chunk) => {
      output[name] += chunk;
    });
  }

  return {
    proc,
    result: new Promise((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code, signal) => {
        if (code === 0 || canFail) {
          resolve(output);
        } else {
          reject(
            new Error(
              `Exited with code ${code}, signal ${signal}\n${output.stderr}`,
            ),
          );
        }
      });
    }),
  };
}

const scenarios = [
  {
    name: "standalone",
    args: [],
  },
  {
    name: "plugin",
    args: ["--plugin"],
  },
];

for (const { name, args } of scenarios) {
  describe(`logging ${name}`, () => {
    it("should logging on successfully build", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on successfully build and respect colors", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-colors-true.config.js",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on successfully build and respect colors #2", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-colors-false.config.js",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(!stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on successfully build when the 'stats' doesn't exist", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.no-stats.config.js",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with the "none" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-none.config.js",
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with the "minimal" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-minimal.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with the "verbose" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-verbose.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with the "true" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-true.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with the "false" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-false.config",
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "stats" option from configuration with custom object value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.stats-object.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on successfully build in multi-compiler mode", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on unsuccessful build", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.error.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging on unsuccessful build in multi-compiler", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.error.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging an warning", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.warning.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it("should logging warnings in multi-compiler mode", async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.warning.config",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging in multi-compiler and respect the "stats" option from configuration', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.one-error-one-warning-one-success",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging in multi-compiler and respect the "stats" option from configuration #2', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG:
          "webpack.array.one-error-one-warning-one-success-with-names",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging in multi-compiler and respect the "stats" option from configuration #3', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.one-error-one-warning-one-no",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging in multi-compiler and respect the "stats" option from configuration #4', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.one-error-one-warning-one-object",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging in multi-compiler and respect the "stats" option from configuration #5', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.dev-server-false-logging",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging an error in "watch" method', async (t) => {
      const { proc, result } = run(
        args,
        { WEBPACK_BREAK_WATCH: true },
        { canFail: true },
      );

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stderr } = await result;

      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    if (os.platform() !== "win32") {
      it('should logging an error from the fs error when the "writeToDisk" option is "true"', async () => {
        const outputDir = path.resolve(
          __dirname,
          "./outputs/write-to-disk-mkdir-error",
        );

        fs.mkdirSync(outputDir, { recursive: true });
        fs.chmodSync(outputDir, 0o400);

        const { proc, result } = run(
          args,
          {
            WEBPACK_CONFIG: "webpack.simple.config",
            WCF_output_filename: "bundle.js",
            WCF_output_path: outputDir,
            WCF_infrastructureLogging_level: "log",
            WMC_writeToDisk: true,
          },
          { canFail: true },
        );

        proc.stderr.on("data", () => {
          proc.stdin.write("|exit|");
        });

        const { stdout, stderr } = await result;

        assert.ok(extractErrorEntry(stdout + stderr).includes("Error: EACCES"));

        fs.chmodSync(outputDir, 0o700);
        fs.rmSync(outputDir, { recursive: true, force: true });
      });
    }

    it('should logging on successfully build using the "stats" option for middleware with the "true" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WMC_stats: true,
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with the "false" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WMC_stats: false,
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with the "none" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WMC_stats: "none",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with the "normal" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WMC_stats: "normal",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with the "verbose" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WMC_stats: "verbose",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with object value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with the object value and colors', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object_colors_true",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build using the "stats" option for middleware with object value and no colors', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object_colors_false",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(!stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with the "true" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WMC_stats: true,
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with the "false" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WMC_stats: false,
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with the "normal" value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WMC_stats: "normal",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with the object value', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with object value and colors', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object_colors_true",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully multi-compiler build using the "stats" option for middleware with object value and no colors', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.array.logging.config.js",
        WEBPACK_DEV_MIDDLEWARE_STATS: "object_colors_false",
        FORCE_COLOR: true,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(!stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });

    it('should logging on successfully build and respect the "NO_COLOR" env', async (t) => {
      const { proc, result } = run(args, {
        WEBPACK_CONFIG: "webpack.config",
        NO_COLOR: true,
        NODE_NO_WARNINGS: 1,
      });

      let data = "";

      proc.stdout.on("data", (chunk) => {
        data += chunk.toString();

        if (/compiled-for-tests/gi.test(data)) {
          proc.stdin.write("|exit|");
        }
      });

      proc.stderr.on("data", () => {
        proc.stdin.write("|exit|");
      });

      const { stdout, stderr } = await result;

      assert.ok(!stdout.includes("\u001B[1m"));
      t.assert.snapshot(stdoutToSnapshot(stdout));
      t.assert.snapshot(stderrToSnapshot(stderr));
    });
  });
}
