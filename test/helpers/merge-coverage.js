// The hot client is instrumented in the browser (see `browser-coverage.js`),
// `src` by `node:test` in this process. This turns the browser's counters into
// a report of their own, which codecov merges with the other ones.
const fs = require("node:fs");
const path = require("node:path");

const libCoverage = require("istanbul-lib-coverage");
const libReport = require("istanbul-lib-report");
const reports = require("istanbul-reports");

const ROOT = path.join(__dirname, "..", "..");
const E2E_DIR = path.join(ROOT, "coverage", "e2e");

const coverageMap = libCoverage.createCoverageMap({});

if (fs.existsSync(E2E_DIR)) {
  for (const file of fs.readdirSync(E2E_DIR)) {
    if (file.endsWith(".json")) {
      coverageMap.merge(
        JSON.parse(fs.readFileSync(path.join(E2E_DIR, file), "utf8")),
      );
    }
  }
}

const context = libReport.createContext({
  coverageMap,
  dir: path.join(ROOT, "coverage-client"),
});

reports.create("lcovonly").execute(context);
reports.create("text", { skipEmpty: true }).execute(context);
