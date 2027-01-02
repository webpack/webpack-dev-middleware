// Only for Node.js 20, the other versions run the same tests with `node:test`.
module.exports = {
  testEnvironment: "node",
  testMatch: ["<rootDir>/test/*.test.js", "<rootDir>/test/utils/*.test.js"],
  // The benchmark check has a CI job of its own, `npm run test:benchmark`
  testPathIgnorePatterns: ["/node_modules/", "/test/benchmark"],
  // The first webpack build in a child process can be slow on a loaded machine
  testTimeout: 60000,
  moduleNameMapper: {
    "^node:test$": "<rootDir>/test/helpers/jest-node-test.js",
  },
  // `hono` is ESM only, which Jest cannot `require()`
  transformIgnorePatterns: ["/node_modules/(?!hono/)"],
  collectCoverageFrom: ["src/**/*.js", "client-src/**/*.js"],
};
