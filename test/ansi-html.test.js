import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import ansiHTML, { setColors } from "../client-src/utils/ansi-html";

const E = "\u001B";

// Named, so a case reads as what it is rather than as a run of escapes — and
// so no code sits flush against the text it colours.
const BOLD = `${E}[1m`;
const NO_BOLD = `${E}[22m`;
const RED = `${E}[31m`;
const YELLOW = `${E}[33m`;
const GREY = `${E}[90m`;
const RED_BG = `${E}[41m`;
const NO_COLOR = `${E}[39m`;
const NO_BG = `${E}[49m`;
const RESET = `${E}[0m`;
const RESET_SHORT = `${E}[m`;
const INVERSE = `${E}[7m`;
const NO_INVERSE = `${E}[27m`;
const BOLD_RED = `${E}[1;31m`;
const UNKNOWN = `${E}[99m`;
const ITALIC = `${E}[3m`;
const NO_ITALIC = `${E}[23m`;
const UNDER = `${E}[4m`;
const NO_UNDER = `${E}[24m`;
const STRIKE = `${E}[9m`;
const NO_STRIKE = `${E}[29m`;

// The palette the overlay uses. `reset` is `"transparent"` twice, which is how
// a palette says to leave the page's own colours alone.
const PALETTE = {
  reset: ["transparent", "transparent"],
  black: "181818",
  red: "ff3348",
  green: "3fff4f",
  yellow: "ffd30e",
  blue: "169be0",
  magenta: "f840b7",
  cyan: "0ad8e9",
  lightgrey: "ebe7e3",
  darkgrey: "6d7891",
};

// A loader colours its output, and those sequences travel in the error's
// message all the way to the overlay. This is the one part of the overlay with
// real edge cases — nesting, a sequence that never closes — and it had no test
// of its own while it was a dependency.
describe("ansi colours as html", () => {
  beforeEach(() => {
    setColors(PALETTE);
  });

  it("leaves text with no escapes exactly as it is", () => {
    assert.strictEqual(
      ansiHTML("nothing to colour here"),
      "nothing to colour here",
    );
  });

  it("colours a foreground sequence", () => {
    assert.strictEqual(
      ansiHTML(`a ${RED}red${NO_COLOR} b`),
      'a <span style="color:#ff3348;">red</span> b',
    );
  });

  it("nests a weight inside a colour", () => {
    // What babel-loader actually emits: bold, then red, then each closed.
    assert.strictEqual(
      ansiHTML(`${BOLD}${RED}boom${NO_COLOR}${NO_BOLD} tail`),
      '<span style="font-weight:bold;">' +
        '<span style="color:#ff3348;">boom</span></span> tail',
    );
  });

  it("colours a background", () => {
    assert.strictEqual(
      ansiHTML(`${RED_BG}bg${NO_BG}`),
      '<span style="background:#ff3348;">bg</span>',
    );
  });

  it("uses the palette's own grey for the dim colour", () => {
    assert.strictEqual(
      ansiHTML(`${GREY}dim${NO_COLOR}`),
      '<span style="color:#6d7891;">dim</span>',
    );
  });

  it("opens the tags that are tags rather than styles", () => {
    assert.strictEqual(
      ansiHTML(
        `${ITALIC}i${NO_ITALIC} ${UNDER}u${NO_UNDER} ${STRIKE}d${NO_STRIKE}`,
      ),
      "<i>i</i> <u>u</u> <del>d</del>",
    );
  });

  it("closes what a sequence left open", () => {
    // Otherwise the span leaks into the rest of the card.
    assert.strictEqual(
      ansiHTML(`${RED}unclosed`),
      '<span style="color:#ff3348;">unclosed</span>',
    );
  });

  it("drops a parameter it has nothing for", () => {
    assert.strictEqual(ansiHTML(`${UNKNOWN}unknown${NO_COLOR}`), "unknown");
  });

  it("closes nothing when a sequence repeats itself", () => {
    // The second `31` closes the span the first opened, so the `39` that
    // follows has nothing left to close. The package emitted its `</span>`
    // regardless, leaving an unmatched tag in the middle of the message.
    assert.strictEqual(
      ansiHTML(`${RED}a${RED}b${NO_COLOR}c`),
      '<span style="color:#ff3348;">a</span>bc',
    );
  });

  // The package stacked parameters and closed with a hardcoded `</span>`, so
  // an element opened as a tag was closed as a span, and interleaved
  // sequences crossed their tags. The highlighters wrap their own spans around
  // this output afterwards, and crossed tags there take the card with them.
  describe("closes what is actually open", () => {
    it("closes an unclosed tag with its own tag", () => {
      // Was `<i>x</span>`.
      assert.strictEqual(ansiHTML(`${ITALIC}x`), "<i>x</i>");
    });

    it("does not close a tag with a span's closer", () => {
      // Was `<i>x</span>`, leaving the `<i>` open for the rest of the card.
      assert.strictEqual(ansiHTML(`${ITALIC}x${NO_COLOR}`), "<i>x</i>");
    });

    it("keeps a colour inside a tag nested", () => {
      // Was `<i><span style="…">x</i></span>` — crossed.
      assert.strictEqual(
        ansiHTML(`${ITALIC}${RED}x${NO_ITALIC}`),
        '<i><span style="color:#ff3348;">x</span></i>',
      );
    });

    it("keeps a tag inside a colour nested", () => {
      // Was `<span style="…"><i>x</span></span>`.
      assert.strictEqual(
        ansiHTML(`${RED}${ITALIC}x${NO_COLOR}`),
        '<span style="color:#ff3348;"><i>x</i></span>',
      );
    });

    it("closes back through everything a repeat opened inside itself", () => {
      assert.strictEqual(
        ansiHTML(`${RED}a${ITALIC}b${RED}c`),
        '<span style="color:#ff3348;">a<i>b</i></span>c',
      );
    });

    it("never produces markup that does not nest", () => {
      // Case by case only covers what someone thought of. This walks the
      // output of every short combination and checks each closing tag matches
      // the innermost thing still open.
      const sequences = [
        ITALIC,
        NO_ITALIC,
        UNDER,
        NO_UNDER,
        RED,
        NO_COLOR,
        BOLD,
        NO_BOLD,
        RESET,
        INVERSE,
        RED_BG,
        NO_BG,
      ];

      /**
       * @param {string} html markup
       * @returns {string[]} the tags left open, if any
       */
      const unclosed = (html) => {
        /** @type {string[]} */
        const open = [];

        for (const tag of html.match(/<\/?[a-z]+/g) || []) {
          if (tag.charAt(1) === "/") {
            const name = tag.slice(2);

            // A close with nothing open, or one that does not match what is
            // innermost, is markup that does not nest.
            if (open.pop() !== name) {
              return [`mismatched ${tag}`];
            }
          } else {
            open.push(tag.slice(1));
          }
        }

        return open;
      };

      for (const first of sequences) {
        for (const second of sequences) {
          for (const third of sequences) {
            const input = `${first}a${second}b${third}c`;

            assert.deepStrictEqual(
              { input, unclosed: unclosed(ansiHTML(input)) },
              {
                input,
                unclosed: [],
              },
            );
          }
        }
      }
    });
  });

  it("leaves an escape that is not a colour alone", () => {
    // A screen clear is not this function's business, and mangling it would
    // put an escape in front of the reader.
    assert.strictEqual(
      ansiHTML(`before ${E}[2J after`),
      `before ${E}[2J after`,
    );
  });

  // The palette says `"transparent"`, which is not a colour. Written into a
  // hex slot it produced `color:#transparent`, and the overlay's reset worked
  // only because a browser drops an invalid declaration.
  it("leaves out a declaration the palette has no colour for", () => {
    assert.strictEqual(
      ansiHTML(`${YELLOW}warn${RESET} after`),
      '<span style="color:#ffd30e;">warn' +
        '<span style="font-weight:normal;opacity:1;"> after</span></span>',
    );
  });

  it("opens a span with no style at all rather than an empty one", () => {
    // Inverse swaps the reset pair, and this palette has no colour in it.
    assert.strictEqual(
      ansiHTML(`${INVERSE}inverse${NO_INVERSE}`),
      "<span>inverse</span>",
    );
  });

  // One sequence can carry several parameters. It used to match nothing, so
  // the escape stayed in the output for the reader to see.
  it("applies every parameter of one sequence", () => {
    assert.strictEqual(
      ansiHTML(`${BOLD_RED}both${RESET}`),
      '<span style="font-weight:bold;"><span style="color:#ff3348;">both' +
        '<span style="font-weight:normal;opacity:1;"></span></span></span>',
    );
  });

  it("reads an empty parameter as a reset", () => {
    // `\u001b[m` is how `\u001b[0m` is written short.
    assert.strictEqual(
      ansiHTML(`${RESET_SHORT}reset`),
      '<span style="font-weight:normal;opacity:1;">reset</span>',
    );
  });

  describe("with a palette of its own", () => {
    it("takes a hex colour without its hash", () => {
      setColors({ ...PALETTE, red: "00ff00" });

      assert.strictEqual(
        ansiHTML(`${RED}green now${NO_COLOR}`),
        '<span style="color:#00ff00;">green now</span>',
      );
    });

    it("takes a colour that is not hex as it is written", () => {
      // The `#` is only added back to a hex value, so anything else a palette
      // carries reaches the style as it was given.
      setColors({ ...PALETTE, red: "rgb(1 2 3)" });

      assert.strictEqual(
        ansiHTML(`${RED}written${NO_COLOR}`),
        '<span style="color:rgb(1 2 3);">written</span>',
      );
    });

    it("takes a reset colour, when the palette names one", () => {
      setColors({ ...PALETTE, reset: ["ffffff", "000000"] });

      assert.strictEqual(
        ansiHTML(`${RESET}reset`),
        '<span style="font-weight:normal;opacity:1;color:#ffffff;background:#000000;">reset</span>',
      );
    });

    it("takes a reset given as one colour", () => {
      setColors({ ...PALETTE, reset: "ffffff" });

      assert.strictEqual(
        ansiHTML(`${RESET}reset`),
        '<span style="font-weight:normal;opacity:1;color:#ffffff;">reset</span>',
      );
    });

    it("falls back to black for a colour the palette left out", () => {
      setColors({ reset: ["transparent", "transparent"] });

      assert.strictEqual(
        ansiHTML(`${RED}no red${NO_COLOR}`),
        '<span style="color:#000;">no red</span>',
      );
    });
  });
});
