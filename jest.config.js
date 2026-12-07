// The browser e2e suites run serially through `npm run test:e2e` — excluded
// here so the regular run stays parallel. The ignore lifts itself when a
// test/e2e path is requested explicitly (a CLI flag would swallow positional
// file arguments, --testPathIgnorePatterns being variadic).
const runningE2E = process.argv.some((arg) => arg.includes("test/e2e"));
// The benchmark check loads the machine for a while, so it runs in a CI job of
// its own, through `npm run test:benchmark`, and not in every test job.
const runningBenchmark = process.argv.some((arg) =>
  arg.includes("test/benchmark"),
);

module.exports = {
  testEnvironment: "node",
  collectCoverage: false,
  // The hot client is shipped code too, so a gap in `client-src` has to show
  // up on the report the same way a gap in `src` does.
  collectCoverageFrom: ["src/**/*.js", "client-src/**/*.js"],
  coveragePathIgnorePatterns: ["test", "<rootDir>/node_modules"],
  moduleFileExtensions: ["js", "json"],
  testMatch: ["**/test/**/*.test.js"],
  testPathIgnorePatterns: [
    "/node_modules/",
    ...(runningE2E ? [] : ["/test/e2e/"]),
    ...(runningBenchmark ? [] : ["/test/benchmark"]),
  ],
  setupFilesAfterEnv: ["<rootDir>/setupTest.js"],
  globalSetup: "./test/helpers/globalSetup.js",
  snapshotResolver: "./test/helpers/snapshotResolver.js",
};
