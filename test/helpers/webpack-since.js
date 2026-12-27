import webpack from "webpack";

/**
 * Whether the webpack under test is `version` or later, for behaviour a
 * webpack release fixed.
 * @param {string} version a release, as `major.minor.patch`
 * @returns {boolean} true when the installed webpack has it
 */
function webpackSince(version) {
  const installed = webpack.version.split(".").map(Number);
  const wanted = version.split(".").map(Number);

  for (let i = 0; i < wanted.length; i++) {
    if (installed[i] !== wanted[i]) {
      return installed[i] > wanted[i];
    }
  }

  return true;
}

export default webpackSince;
