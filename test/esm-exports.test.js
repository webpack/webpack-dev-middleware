import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ENTRY = pathToFileURL(path.resolve(__dirname, "../src/index.js")).href;

describe("ES module exports", () => {
  it("exposes the framework wrappers as named imports", () => {
    // Node.js finds the named exports of a CommonJS module by reading its
    // source, so this has to run in node.js itself rather than through Jest.
    const script = `
      import wdm, { hapiWrapper, koaWrapper, honoWrapper } from ${JSON.stringify(ENTRY)};

      process.stdout.write(
        JSON.stringify({
          hapiWrapper: hapiWrapper === wdm.hapiWrapper && typeof hapiWrapper,
          koaWrapper: koaWrapper === wdm.koaWrapper && typeof koaWrapper,
          honoWrapper: honoWrapper === wdm.honoWrapper && typeof honoWrapper,
        }),
      );
    `;

    expect(
      JSON.parse(
        execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          encoding: "utf8",
        }),
      ),
    ).toEqual({
      hapiWrapper: "function",
      koaWrapper: "function",
      honoWrapper: "function",
    });
  });
});
