import webpack from "webpack";

/**
 * Whether the webpack under test is `version` or later, for behaviour a
 * webpack release fixed.
 * @param {string} version a release, as `major.minor.patch`
 * @returns {boolean} true when the installed webpack has it
 */
function webpackSince(version) {
  // A prerelease, as `5.115.0-rc.1`, comes before its own release.
  const [core, prerelease] = webpack.version.split("-", 2);
  const installed = core.split(".").map(Number);
  const wanted = version.split(".").map(Number);

  for (let i = 0; i < wanted.length; i++) {
    if (installed[i] !== wanted[i]) {
      return installed[i] > wanted[i];
    }
  }

  return prerelease === undefined;
}

export default webpackSince;
