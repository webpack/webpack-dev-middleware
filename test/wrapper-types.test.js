import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";

describe("wrapper types", () => {
  it("exposes each wrapper's middleware API and preserves request/response types", () => {
    const { stdout } = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, "../node_modules/typescript/bin/tsc"),
        "--ignoreConfig",
        "--strict",
        "--noEmit",
        "--skipLibCheck",
        "--module",
        "nodenext",
        "--types",
        "node",
        path.resolve(__dirname, "fixtures/types/wrappers.cts"),
      ],
      { encoding: "utf8" },
    );

    assert.strictEqual(stdout, "");
  });
});
