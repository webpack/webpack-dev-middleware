// The client logs through webpack's own `Logger` and `createConsoleLogger`,
// which are node-side source: classes, `const`, spread. Bundled for a page as
// they are, an `["web", "es5"]` build carries that syntax to a browser that
// cannot parse it, and webpack does not transpile `node_modules`. So the built
// client gets ES5 copies of the two next to it, and `babel.config.js` points
// its import at them; the source checkout keeps importing webpack's directly.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { transformFileAsync } from "@babel/core";
import { parse } from "acorn";

// Not `import.meta.dirname`: this package supports node.js 20.9, which does not
// have it.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "client", "modules", "logger");
const require = createRequire(import.meta.url);
const WEBPACK_LIB = path.dirname(require.resolve("webpack/lib/index.js"));

// What a page runs in place of a webpack module that reaches for node, and
// the names it gives; a copy that asks the module for any other name fails
// the build. Time as `process.hrtime()` gives it, from `performance.now()`.
const STAND_INS = {
  "util/nodeApi.js": {
    names: ["hrtime"],
    code: `"use strict";

function now() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

module.exports.hrtime = function hrtime(previous) {
  var milliseconds = now();
  var seconds = Math.floor(milliseconds / 1000);
  var nanoseconds = Math.round((milliseconds - seconds * 1000) * 1e6);

  if (nanoseconds === 1e9) {
    seconds++;
    nanoseconds = 0;
  }

  if (previous) {
    seconds -= previous[0];
    nanoseconds -= previous[1];

    if (nanoseconds < 0) {
      seconds--;
      nanoseconds += 1e9;
    }
  }

  return [seconds, nanoseconds];
};
`,
  },
};

/**
 * Every use of `require` in a module's code, comments and strings aside. Each
 * must be a call with one string, or the module fails the build.
 * @param {string} source a module's code
 * @param {string} message the error to fail with
 * @returns {{ call: EXPECTED_ANY, parent: EXPECTED_ANY }[]} the calls, in order
 */
function findRequires(source, message) {
  /** @type {{ call: EXPECTED_ANY, parent: EXPECTED_ANY }[]} */
  const calls = [];

  /**
   * @param {EXPECTED_ANY} node a syntax node
   * @param {EXPECTED_ANY[]} parents its ancestors, nearest last
   */
  function visit(node, parents) {
    const parent = parents.at(-1) || {};

    // A property named `require`, as in `a.require` or `{ require: a }`, is
    // not the function.
    const isPropertyName =
      (parent.type === "MemberExpression" && parent.property === node) ||
      (parent.type === "Property" && parent.key === node);

    if (
      node.type === "Identifier" &&
      node.name === "require" &&
      (!isPropertyName || parent.computed)
    ) {
      const [argument] = parent.arguments || [];

      if (
        parent.type !== "CallExpression" ||
        parent.callee !== node ||
        parent.arguments.length !== 1 ||
        argument.type !== "Literal" ||
        typeof argument.value !== "string"
      ) {
        throw new Error(message);
      }

      calls.push({ call: parent, parent: parents.at(-2) });
    }

    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === "string") {
          visit(child, [...parents, node]);
        }
      }
    }
  }

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }), []);

  return calls.toSorted((a, b) => a.call.start - b.call.start);
}

/**
 * Fails unless every require of `request` in `source` takes, by destructuring,
 * only names the stand-in gives.
 * @param {string} source a webpack module, as webpack wrote it
 * @param {string} request what it requires a stand-in with
 * @param {{ names: string[] }} standIn the stand-in
 * @param {string} message the error to fail with
 */
function checkStandInImports(source, request, standIn, message) {
  for (const { call, parent } of findRequires(source, message)) {
    if (call.arguments[0].value !== request) {
      continue;
    }

    const pattern =
      parent && parent.type === "VariableDeclarator" && parent.init === call
        ? parent.id
        : undefined;

    if (
      !pattern ||
      pattern.type !== "ObjectPattern" ||
      pattern.properties.some(
        (/** @type {EXPECTED_ANY} */ property) =>
          property.type !== "Property" ||
          property.computed ||
          !standIn.names.includes(property.key.name),
      )
    ) {
      throw new Error(message);
    }
  }
}

// Afresh, so no copy a former webpack needed is left behind.
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

/** @type {Map<string, string>} copied module, relative to `webpack/lib`, to its file in `OUT` */
const copies = new Map();
/** @type {string[]} */
const queue = [];

/**
 * @param {string} module a module, relative to `webpack/lib`
 * @returns {string} the file its copy is written to, in `OUT`
 */
function copyName(module) {
  if (!copies.has(module)) {
    const name = `${path.basename(module, ".js")}.cjs`;

    if ([...copies.values()].includes(name)) {
      throw new Error(`Two of webpack's logger modules are named ${name}`);
    }

    copies.set(module, name);
    queue.push(module);
  }

  return /** @type {string} */ (copies.get(module));
}

copyName("logging/Logger.js");
copyName("logging/createConsoleLogger.js");

// `copyName` adds what each copy requires, so the loop takes those in too.
for (let index = 0; index < queue.length; index++) {
  const module = queue[index];
  const file = path.join(WEBPACK_LIB, module);
  const header = `// Generated by scripts/build-client-logger.mjs from webpack/lib/${module} — do not edit.\n`;
  const standIn = STAND_INS[/** @type {keyof typeof STAND_INS} */ (module)];

  if (standIn) {
    await writeFile(path.join(OUT, copyName(module)), header + standIn.code);
    continue;
  }

  const original = await readFile(file, "utf8");
  const result = await transformFileAsync(file, {
    babelrc: false,
    configFile: false,
    // CommonJS as webpack wrote it; only the syntax is lowered.
    sourceType: "script",
    presets: [["@babel/preset-env", { modules: false, targets: { ie: "11" } }]],
  });

  // `.cjs`, because `client/` is marked as ES modules and these are not; each
  // require between them has to name the renamed file. A page has nothing to
  // load any other require with.
  const transformed = /** @type {string} */ (result && result.code);

  // One this script cannot follow, such as `require(name)`, fails as well.
  const calls = findRequires(
    transformed,
    `webpack/lib/${module} has a require this script cannot follow`,
  );
  let code = transformed;

  // From the last, so the positions of those before stay right.
  for (const { call } of calls.toReversed()) {
    const request = call.arguments[0].value;

    if (!request.startsWith(".")) {
      throw new Error(
        `webpack/lib/${module} requires "${request}", which a page cannot load`,
      );
    }

    const required = path
      .relative(WEBPACK_LIB, path.resolve(path.dirname(file), request))
      .split(path.sep)
      .join("/");
    const target = required.endsWith(".js") ? required : `${required}.js`;
    const targetStandIn =
      STAND_INS[/** @type {keyof typeof STAND_INS} */ (target)];

    if (targetStandIn) {
      checkStandInImports(
        original,
        request,
        targetStandIn,
        `webpack/lib/${module} asks webpack/lib/${target} for more than its stand-in gives: ${targetStandIn.names.join(", ")}`,
      );
    }

    code = `${code.slice(0, call.start)}require("./${copyName(target)}")${code.slice(call.end)}`;
  }

  await writeFile(path.join(OUT, copyName(module)), `${header}${code}\n`);
}
