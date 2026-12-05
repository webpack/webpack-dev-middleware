import webpack from "webpack";

import defaultConfig from "../fixtures/webpack.config";

/** @import { Compiler, Configuration } from "webpack" */

/**
 * @param {Configuration} config config
 * @returns {Compiler} compiler
 */
function getCompiler(config) {
  return webpack(config || defaultConfig);
}

export default getCompiler;
