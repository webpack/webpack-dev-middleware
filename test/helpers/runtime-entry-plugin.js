import webpack from "webpack";

const PLUGIN_NAME = "RuntimeEntryPluginStandIn";

/**
 * @param {import("webpack").Module} module module
 * @returns {boolean} whether it builds JavaScript, which a stylesheet or an asset does not
 */
function runsJavaScript(module) {
  return /** @type {ReadonlySet<string>} */ (
    module.getSourceBasicTypes
      ? module.getSourceBasicTypes()
      : module.getSourceTypes()
  ).has("javascript");
}

/**
 * Stands in for webpack's `RuntimeEntryPlugin` on a webpack without it: in
 * `finishMake`, it adds its module first to each entry point that has no
 * `dependOn`, builds JavaScript or holds others' runtime, and `filter` accepts.
 */
export default class RuntimeEntryPlugin {
  /**
   * @param {string} context where the request is resolved from
   * @param {string} request the module to run first
   * @param {{ filter?: (name: string, compilation: import("webpack").Compilation) => boolean }=} options which entry points get it
   */
  constructor(context, request, { filter = () => true } = {}) {
    this.context = context;
    this.request = request;
    this.accepts = filter;
  }

  /**
   * @param {import("webpack").Compiler} compiler compiler
   */
  apply(compiler) {
    compiler.hooks.compilation.tap(
      PLUGIN_NAME,
      (compilation, { normalModuleFactory }) => {
        compilation.dependencyFactories.set(
          webpack.dependencies.EntryDependency,
          normalModuleFactory,
        );
      },
    );
    compiler.hooks.finishMake.tapPromise(
      { name: PLUGIN_NAME, stage: 100 },
      async (compilation) => {
        const { entries, moduleGraph } = compilation;
        const dependedOn = new Set(
          [...entries.values()].flatMap(
            ({ options }) => options.dependOn || [],
          ),
        );
        const names = [...entries]
          .filter(
            ([name, { options, dependencies }]) =>
              !options.dependOn &&
              (dependedOn.has(name) ||
                dependencies.some((dependency) => {
                  const module = moduleGraph.getModule(dependency);

                  return Boolean(module) && runsJavaScript(module);
                })) &&
              this.accepts(name, compilation),
          )
          .map(([name]) => name);

        for (const name of names) {
          const dependency = webpack.EntryPlugin.createDependency(
            this.request,
            { name },
          );

          await new Promise((resolve, reject) => {
            compilation.addEntry(this.context, dependency, { name }, (error) =>
              error ? reject(error) : resolve(undefined),
            );
          });

          // First, before the entry point's own modules.
          const { dependencies } = /** @type {import("webpack").EntryData} */ (
            compilation.entries.get(name)
          );

          dependencies.unshift(
            /** @type {import("webpack").Dependency} */ (dependencies.pop()),
          );
        }
      },
    );
  }
}
