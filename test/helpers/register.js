const { snapshot } = require("node:test");

// `babel.config.js` compiles everything, the client included, to CommonJS for tests
process.env.NODE_ENV = "test";

// The sources and the tests are ECMAScript modules whose requests have no extension
require("@babel/register").default({
  // `cache` would be shared with the other versions of Node.js
  cache: false,
});

// Keep text readable instead of escaping it as JSON
snapshot.setDefaultSnapshotSerializers([
  (value) =>
    typeof value === "string" ? value : JSON.stringify(value, null, 2),
]);
