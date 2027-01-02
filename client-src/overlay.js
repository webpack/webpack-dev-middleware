import { problemLine } from "./problem.js";
import theme from "./theme.js";
import ansiHTML, { setColors } from "./utils/ansi-html.js";
import openEditorUrl from "./utils/open-editor-url.js";

// Re-exported so a consumer that shows problems in the console as well as in
// the overlay has one import for both. `./client/problem` is the same thing
// without the overlay, for one that only formats.
export { formatProblem, problemLine } from "./problem.js";

/** @type {Record<string, string>} */
const characterReferences = {
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  "&": "&amp;",
};

/**
 * Encode the characters that are meaningful in HTML. Inlined (same as
 * webpack-dev-server's overlay) so the client does not need `html-entities`.
 * @param {string} text raw text
 * @returns {string} entity-encoded text
 */
function encodeHtmlEntity(text) {
  if (!text) {
    return "";
  }

  return text.replace(/[<>'"&]/g, (character) => {
    return characterReferences[character];
  });
}

const DEFAULT_OVERLAY_ID = "webpack-dev-middleware-hot-overlay";

// The id of the overlay's element, which is what anything outside this module
// has to find it by — a test, a screenshot tool, an integration that hides it.
// Settable so a package embedding this overlay can keep the id its own users
// already query, rather than having them all chase a rename.
//
// Read when the element is built and not after: the overlay is one element
// shared by every copy of this module on the page, so the first copy to open it
// names it. Two copies asking for different ids is a misconfiguration, not a
// case to support.
let overlayId = DEFAULT_OVERLAY_ID;

// The overlay lives inside an `about:blank` iframe (same pattern as
// webpack-dev-server) so page styles cannot leak into it and its styles cannot
// leak out. Every style is applied through the CSSOM (`element.style`), which
// a strict `style-src` Content Security Policy allows, unlike inline `style`
// attributes.

/**
 * Whether a key press is Escape. `"Esc"` and the key code are what older
 * browsers — the ES5 ones this runtime still supports — report for it.
 * @param {KeyboardEvent} event the key press
 * @returns {boolean} true for Escape
 */
function isEscape(event) {
  return event.key === "Escape" || event.key === "Esc" || event.keyCode === 27;
}

/**
 * The iframe acts as the backdrop: it covers the viewport and dims the page.
 * @type {Record<string, string | number>}
 */
const backdropStyles = {
  position: "fixed",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: "100vw",
  height: "100vh",
  border: "none",
  // The highest a browser allows, as webpack-dev-server's overlay always had:
  // a page's own modal or toast must not cover the build's errors.
  zIndex: 2147483647,
  background: theme.backdrop,
};

/** @type {Record<string, string | number>} */
const styles = {
  // Dark panel; the top accent bar color is set per problem type in showProblems.
  position: "relative",
  background: theme.panel,
  color: theme.text,
  lineHeight: "1.6",
  whiteSpace: "pre-wrap",
  fontFamily: "Menlo, Consolas, 'Courier New', monospace",
  fontSize: "14px",
  width: "100%",
  maxWidth: "960px",
  maxHeight: "90vh",
  margin: "auto",
  padding: "28px 32px",
  boxSizing: "border-box",
  borderRadius: "8px",
  borderTop: "3px solid #ff3348",
  boxShadow: "0 8px 40px rgba(0,0,0,0.5)",
  overflow: "auto",
  direction: "ltr",
  textAlign: "left",
};

/** @type {Record<string, string | number>} */
const bodyStyles = {
  margin: 0,
  padding: "32px",
  boxSizing: "border-box",
  minHeight: "100vh",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  overflow: "auto",
  background: "transparent",
};

/** @type {Record<string, string | number>} */
const closeButtonStyles = {
  position: "absolute",
  top: "8px",
  right: "12px",
  border: "none",
  background: "transparent",
  color: theme.muted,
  fontSize: "22px",
  lineHeight: "1",
  cursor: "pointer",
  padding: "0",
};

/** @type {Record<string, string | string[]>} */
const colors = {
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

// At load, the way the package this replaced initialised itself: a message can
// carry colours before anyone has configured anything, and `ansiColors` below
// only re-reads the palette when it has changed it.
setColors(colors);

/**
 * @typedef {object} OverlayState
 * @property {HTMLIFrameElement | null} frame overlay iframe
 * @property {HTMLElement | null} card visible panel inside the iframe
 * @property {boolean} runtimeListenersAttached whether the window listeners are attached
 * @property {boolean} hostKeydownAttached whether the host document's Escape listener is attached
 * @property {boolean} focusOnRender whether the next render is the first one of a newly opened overlay
 * @property {number} pageIndex page shown when paginating
 * @property {Element | null} previousActiveElement what the page had focused before the overlay opened
 * @property {Record<string, { type: "errors" | "warnings", lines: string[] }>} problemsBySource each reporting source's problems
 * @property {{ type: "errors" | "warnings", lines: string[] } | null} currentProblems union of every source, as displayed
 * @property {{ createHTML: (value: string) => string } | undefined} trustedTypesPolicy trusted types policy
 * @property {boolean | ((error: Error) => boolean)} catchRuntimeError whether (or which) runtime errors are shown — shared, so the copy that attached the window listeners honors every copy's configuration
 */

/** @returns {OverlayState} fresh overlay state */
function createOverlayState() {
  return {
    frame: null,
    card: null,
    runtimeListenersAttached: false,
    hostKeydownAttached: false,
    focusOnRender: false,
    pageIndex: 0,
    previousActiveElement: null,
    problemsBySource: {},
    currentProblems: null,
    trustedTypesPolicy: undefined,
    catchRuntimeError: false,
  };
}

// The DOM/problem state is a per-page singleton shared through `window`, so
// every bundled copy of this module (e.g. the webpack-dev-server client and
// the webpack-dev-middleware client on the same page) renders into a single
// overlay instead of stacking duplicate iframes.
const OVERLAY_STATE_KEY = "__webpack_dev_middleware_hot_overlay_state__";

/** @type {OverlayState} */
const state = (() => {
  // The browser suite cannot produce a document-less environment; this is the
  // guard for a server-side import of the bundle.
  /* istanbul ignore next -- @preserve */
  if (typeof window === "undefined") {
    return createOverlayState();
  }

  const holder =
    /** @type {Window & { [OVERLAY_STATE_KEY]?: OverlayState & Record<string, unknown> }} */ (
      window
    );

  if (!holder[OVERLAY_STATE_KEY]) {
    holder[OVERLAY_STATE_KEY] = createOverlayState();
  } else {
    // A copy from another package version may have created the state with
    // fewer fields — fill the gaps in place (replacing the object would
    // orphan the references other copies already hold).
    const defaults = createOverlayState();

    for (const key of Object.keys(defaults)) {
      if (!(key in holder[OVERLAY_STATE_KEY])) {
        holder[OVERLAY_STATE_KEY][key] =
          defaults[/** @type {keyof OverlayState} */ (key)];
      }
    }
  }

  return holder[OVERLAY_STATE_KEY];
})();

// Pagination (wdm extension, enabled by default): the card shows one problem
// at a time with prev/next navigation.
let paginate = true;

// When set, the file chips in error messages become clickable and issue
// `GET <endpoint>?fileName=<file:line:column>`. The endpoint itself is
// provided by the server integration (e.g. a route that calls launch-editor,
// like webpack-dev-server's `/webpack-dev-server/open-editor`).
/** @type {string} */
let openEditorEndpoint = "";
// The token the client was given, sent along to an endpoint on this server so
// it can tell the overlay's request from one another page made.
let openEditorToken = "";

// Trusted Types support (same pattern as webpack-dev-server): when the page
// runs under `require-trusted-types-for 'script'`, every `innerHTML` write
// must go through a policy. The policy itself lives in the shared state —
// creating two policies with the same name throws under an enforced CSP.
/** @type {string | undefined} */
let trustedTypesPolicyName;

/**
 * @param {HTMLElement} element element
 * @param {string} html html to assign
 */
function setHTML(element, html) {
  element.innerHTML = state.trustedTypesPolicy
    ? state.trustedTypesPolicy.createHTML(html)
    : html;
}

/**
 * @param {HTMLElement} element element
 * @param {Record<string, string | number>} style style map
 */
function applyStyle(element, style) {
  for (const key of Object.keys(style)) {
    /** @type {Record<string, string | number>} */
    (/** @type {unknown} */ (element.style))[key] = style[key];
  }
}

/**
 * Re-apply the inline `style` attributes produced by `ansi-html` (and our own
 * highlight helpers) through the CSSOM. Under a strict `style-src` CSP the
 * parser ignores `style` attributes, but CSSOM writes are always allowed.
 * @param {HTMLElement} root subtree to normalize
 */
function normalizeInlineStyles(root) {
  // Indexed rather than `for...of`: a `NodeList` is not iterable in an ES5
  // browser, and the loop babel compiles it into throws on one.
  const elements = root.querySelectorAll("[style]");

  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];

    /** @type {HTMLElement} */ (element).style.cssText = /** @type {string} */ (
      element.getAttribute("style")
    );
  }
}

/**
 * @param {"errors" | "warnings"} type problem type
 * @returns {string | string[]} hex color (without `#`) for the given type
 */
function problemColor(type) {
  /** @type {Record<string, string | string[]>} */
  const problemColors = {
    errors: colors.red,
    warnings: colors.yellow,
  };
  return problemColors[type] || colors.red;
}

/**
 * @param {"errors" | "warnings"} type problem type
 * @returns {string} HTML span with a colored badge
 */
function problemType(type) {
  const color = problemColor(type);
  return (
    `<span style="background-color:#${color}; color:#000000; ` +
    'padding:3px 6px; border-radius: 4px;">' +
    `${type.slice(0, -1).toUpperCase()}</span>`
  );
}

/**
 * Highlight the offending line of a code frame — the one webpack marks with a
 * leading `>` gutter — so it stands out from the surrounding context lines.
 * @param {string} html message HTML (already entity-encoded, so `>` is `&gt;`)
 * @returns {string} HTML with the error line wrapped in a colored span
 */
function highlightCodeFrame(html) {
  return html
    .split("\n")
    .map((line) =>
      /^\s*&gt;/.test(line)
        ? '<span style="display:inline-block; width:100%; margin:6px 0; ' +
          'color:#ff6b6b; background-color:rgba(255,107,107,0.12);">' +
          `${line}</span>`
        : line,
    )
    .join("\n");
}

// A frame whose path leads nowhere a reader can open: webpack's own generated
// runtime, which is emitted code with no file behind it. It turns up in a
// stack trace as an absolute path, which a reference below matches, so
// offering to open it would ask the endpoint for something it cannot do.
//
// Node's internals need no entry here: a real frame for one is
// `node:internal/modules/cjs/loader:1105:14`, with no file extension, and a
// reference is only recognized with one.
const GENERATED_RUNTIME_LINE = /webpack[\\/]runtime[\\/]/;

// A file reference in a message or a stack frame. Four shapes, because a stack
// carries more than webpack's own relative paths: `./src/app.js`,
// `/home/me/app.js`, `C:\src\app.js`, and any of those behind a `file://` url.
//
// The leading boundary is what keeps the path inside a url — the `/app.js` of
// `https://example.test/app.js` — out of it. Matched rather than looked behind,
// which this file's ES5 baseline has no syntax for, and re-emitted below.
// `linkify` makes the urls themselves clickable, and runs after this.
const FILE_REFERENCE =
  /(^|[\s(['"])((?:file:\/\/)?(?:\/?[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)[\w.-]*(?:[\\/][\w.-]+)*\.\w+)(:\d+:\d+|\s\d+:\d+)?/g;

/**
 * Highlight the file references webpack reports. The header reference (the one
 * with a `line:col` location, e.g. `./src/render.js 7:2`) is rendered as a file
 * chip; bare paths elsewhere are just underlined.
 * @param {string} html message HTML
 * @returns {string} HTML with file references styled
 */
function highlightFilePath(html) {
  return html
    .split("\n")
    .map((line) =>
      GENERATED_RUNTIME_LINE.test(line) ? line : highlightPaths(line),
    )
    .join("\n");
}

/**
 * The file references on one line.
 * @param {string} line one line of message HTML
 * @returns {string} the line with its file references styled
 */
function highlightPaths(line) {
  return line.replace(FILE_REFERENCE, (match, before, filePath, location) => {
    if (!location) {
      return (
        `${before}<span style="color:${theme.accent}; ` +
        'text-decoration:underline; text-underline-offset:2px;">' +
        `${filePath}</span>`
      );
    }

    if (openEditorEndpoint) {
      const position = location.trim().replace(/^:/, "");

      return (
        `${before}<span style="color:${theme.accent}; cursor:pointer; ` +
        'text-decoration:underline; text-underline-offset:2px;" ' +
        `data-open-file="${filePath}:${position}" ` +
        'title="Click to open in your editor">' +
        `${filePath}</span>${location}`
      );
    }

    return `${before}<span style="color:${theme.accent};">${filePath}</span>${location}`;
  });
}

/**
 * Turn bare `http(s)` URLs in the message into clickable links.
 * @param {string} html message HTML
 * @returns {string} HTML with URLs wrapped in anchor tags
 */
function linkify(html) {
  return html.replace(/https?:\/\/[^\s<>"]+/g, (url) => {
    // Keep trailing punctuation (e.g. a sentence-ending dot) out of the href.
    const trailing = url.match(/[.,;:!?)\]}]+$/);
    const cut = trailing ? trailing[0] : "";
    const href = url.slice(0, url.length - cut.length);
    return (
      `<a href="${href}" target="_blank" rel="noopener noreferrer" ` +
      `style="color:${theme.accent};">${href}</a>${cut}`
    );
  });
}

/**
 * Compute the union of every source's problems. Errors from any source take
 * precedence over warnings, mirroring the reporter's per-bundle behavior.
 * @returns {{ type: "errors" | "warnings", lines: string[] } | null} union
 */
function computeProblemsUnion() {
  /** @type {{ type: "errors" | "warnings", lines: string[] }[]} */
  const slots = [];

  for (const source of Object.keys(state.problemsBySource)) {
    const slot = state.problemsBySource[source];

    // A slot with nothing in it is not something to show. `showProblems`
    // below no longer stores one, but a copy of this module from an older
    // version of the package shares this state and still can.
    if (slot && slot.lines.length > 0) {
      slots.push(slot);
    }
  }

  if (slots.length === 0) {
    return null;
  }

  /** @type {string[]} */
  const errorLines = [];
  /** @type {string[]} */
  const allLines = [];

  for (const slot of slots) {
    if (slot.type === "errors") {
      errorLines.push(...slot.lines);
    }

    allLines.push(...slot.lines);
  }

  return errorLines.length > 0
    ? { type: "errors", lines: errorLines }
    : { type: "warnings", lines: allLines };
}

/**
 * Re-render the card. Late-bound to `renderProblems` below: the listeners
 * `ensureOverlay` attaches re-render, and rendering needs the card
 * `ensureOverlay` creates, so one of the two directions cannot be a direct
 * call.
 * @type {() => void}
 */
let render = () => {};

/**
 * Clamp the page index and re-render.
 * @param {number} index requested page index
 */
function goToPage(index) {
  // Paging is only reachable from a rendered overlay, which implies problems.
  /* istanbul ignore next -- @preserve */
  if (!state.currentProblems) {
    return;
  }

  state.pageIndex = Math.min(
    state.currentProblems.lines.length - 1,
    Math.max(0, index),
  );
  render();
}

/**
 * Remove one source's problems, or the whole overlay.
 * @param {string=} source when given, only that source's problems are
 * dropped and the overlay re-renders the remaining union; without it the
 * overlay is dismissed entirely (Escape, backdrop, close button)
 */
export function clear(source) {
  if (source !== undefined) {
    // The reporter clears its slots on every clean build — when the source
    // never reported anything there is nothing to drop, and re-rendering
    // would needlessly rebuild the card another client is showing.
    if (!Object.prototype.hasOwnProperty.call(state.problemsBySource, source)) {
      return;
    }

    delete state.problemsBySource[source];

    const union = computeProblemsUnion();

    state.currentProblems = union;

    if (union) {
      state.pageIndex = Math.min(state.pageIndex, union.lines.length - 1);
      render();

      return;
    }
  }

  if (state.frame && state.frame.parentNode) {
    /** @type {ParentNode & Node} */
    (state.frame.parentNode).removeChild(state.frame);
  }

  // Hand focus back to whatever had it, or the page is left with focus on a
  // removed element and the next Tab starts from the top of the document.
  const { previousActiveElement } = state;

  if (
    previousActiveElement &&
    typeof (/** @type {HTMLElement} */ (previousActiveElement).focus) ===
      "function" &&
    // Removed from the document while the overlay was up: focusing it does
    // nothing useful, and reading `isConnected` is how to tell.
    previousActiveElement.isConnected !== false
  ) {
    /** @type {HTMLElement} */ (previousActiveElement).focus();
  }

  state.previousActiveElement = null;
  state.focusOnRender = false;
  state.frame = null;
  state.card = null;
  state.problemsBySource = {};
  state.currentProblems = null;
  state.pageIndex = 0;
}

/**
 * Create (or return) the overlay iframe and the card inside it.
 * @returns {HTMLElement | null} the card element, or null when the frame
 * document is not available
 */
function ensureOverlay() {
  if (state.frame && state.card && state.frame.parentNode) {
    return state.card;
  }

  // Only reachable from a script running before <body> exists.
  /* istanbul ignore next -- @preserve */
  if (!document.body) {
    return null;
  }

  // Dismiss the overlay when pressing Escape while the host page has focus —
  // the frame's own keydown listener only fires when the frame is focused.
  // Attached lazily on the first render (and once per page, the flag lives in
  // the shared state) so importing the module stays free of DOM side effects.
  if (!state.hostKeydownAttached) {
    state.hostKeydownAttached = true;
    document.addEventListener("keydown", (event) => {
      if (isEscape(event)) {
        clear();
      }
    });
  }

  // Enable Trusted Types if they are available in the current browser.
  if (window.trustedTypes && !state.trustedTypesPolicy) {
    state.trustedTypesPolicy = window.trustedTypes.createPolicy(
      trustedTypesPolicyName || "webpack-dev-middleware#overlay",
      {
        createHTML: (value) => value,
      },
    );
  }

  // Whatever the page had focused, so it can be given back — the overlay
  // takes focus to be reachable by keyboard, and is rude if it keeps it.
  // `document.activeElement` names the shadow host rather than the control
  // inside it, and focusing a host that does not delegate focus does nothing
  // at all, so descend to the control itself. A closed root reports no
  // `activeElement`, and there the host really is all there is to go back to.
  let previouslyFocused = document.activeElement;

  while (
    previouslyFocused &&
    previouslyFocused.shadowRoot &&
    previouslyFocused.shadowRoot.activeElement
  ) {
    previouslyFocused = previouslyFocused.shadowRoot.activeElement;
  }

  state.previousActiveElement = previouslyFocused;
  // Only the render that opens the overlay takes focus. Paginating re-renders
  // it, and moving focus then would take it off the button being clicked.
  state.focusOnRender = true;

  state.frame = document.createElement("iframe");
  state.frame.id = overlayId;
  // An iframe with no accessible name is announced by its url, which here is
  // `about:blank`.
  state.frame.title = "Build errors and warnings";
  state.frame.src = "about:blank";
  applyStyle(state.frame, backdropStyles);
  document.body.appendChild(state.frame);

  // A same-origin `about:blank` document is available synchronously.
  const frameDocument = state.frame.contentDocument;

  // A same-origin about:blank frame always has a document by this point.
  /* istanbul ignore next -- @preserve */
  if (!frameDocument || !frameDocument.body) {
    document.body.removeChild(state.frame);
    state.frame = null;

    return null;
  }

  applyStyle(frameDocument.body, bodyStyles);

  // Dismiss the overlay when pressing Escape while the frame has focus;
  // navigate between problems with the arrow keys when paginating.
  frameDocument.addEventListener("keydown", (event) => {
    if (isEscape(event)) {
      clear();
    } else if (paginate && event.key === "ArrowLeft") {
      goToPage(state.pageIndex - 1);
    } else if (paginate && event.key === "ArrowRight") {
      goToPage(state.pageIndex + 1);
    }
  });

  // Dismiss the overlay when clicking the backdrop (but not the card itself).
  frameDocument.addEventListener("click", (event) => {
    const target = /** @type {Element | null} */ (event.target);

    // Elements re-rendered away mid-dispatch (e.g. the pagination buttons)
    // are no longer inside the card — do not treat them as backdrop clicks.
    if (target && target.isConnected === false) {
      return;
    }

    if (state.card && !state.card.contains(target)) {
      clear();
    }
  });

  // Open the clicked file reference through the configured endpoint.
  frameDocument.addEventListener("click", (event) => {
    const target = /** @type {Element | null} */ (event.target);
    const opener =
      target && typeof target.closest === "function"
        ? target.closest("[data-open-file]")
        : null;

    if (opener && openEditorEndpoint && typeof fetch === "function") {
      const reference = /** @type {string} */ (
        opener.getAttribute("data-open-file")
      );

      // Said rather than swallowed. Nothing visible happens when the endpoint
      // is not served, or has no editor to open, and a reader who clicked is
      // left wondering whether they missed. `title` so the answer is on the
      // reference they clicked, the console for the detail.
      /**
       * @param {string} reason why it did not open
       */
      const failed = (reason) => {
        opener.setAttribute(
          "title",
          `Could not open ${reference} in your editor`,
        );
        // eslint-disable-next-line no-console
        console.error(
          `[webpack-dev-middleware] Could not open ${reference} in your editor: ${reason}. ` +
            `The overlay asked '${openEditorEndpoint}', which is served by whoever set 'openEditorEndpoint'.`,
        );
      };

      fetch(openEditorUrl(openEditorEndpoint, reference, openEditorToken))
        .then((response) => {
          if (!response.ok) {
            failed(`the endpoint answered ${response.status}`);
          }
        })
        .catch((error) => {
          failed(error && error.message ? error.message : "the request failed");
        });
    }
  });

  // The card is the visible panel that holds the problem messages.
  state.card = frameDocument.createElement("div");
  state.card.id = `${overlayId}-card`;
  applyStyle(state.card, styles);
  frameDocument.body.appendChild(state.card);

  return state.card;
}

/**
 * Render the current problem set into the card.
 */
function renderProblems() {
  // Both guards cover callers that cannot occur in a browser: rendering is
  // driven by a problem set, and `ensureOverlay` only fails without a body.
  /* istanbul ignore next -- @preserve */
  if (!state.currentProblems) {
    return;
  }

  const card = ensureOverlay();

  /* istanbul ignore next -- @preserve */
  if (!card) {
    return;
  }

  const frameDocument = /** @type {Document} */ (
    /** @type {HTMLIFrameElement} */ (state.frame).contentDocument
  );
  const { type, lines } = state.currentProblems;
  const paginated = paginate && lines.length > 1;

  // Emptying the card destroys whatever it had focused, and the browser then
  // falls back to the frame's body — so paging with the keyboard would lose
  // the button being used after the very first press. Which control it was is
  // remembered here and given back below, since the rebuilt one is a
  // different element.
  const previouslyFocused = frameDocument.activeElement;
  const refocus =
    previouslyFocused && card.contains(previouslyFocused)
      ? previouslyFocused.getAttribute("data-control")
      : null;

  // Accent the top bar with the problem color (red for errors, yellow for warnings).
  card.style.borderTopColor = `#${problemColor(type)}`;
  setHTML(card, "");

  // A close (×) button pinned to the top-right corner of the card.
  const closeButton = frameDocument.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "×";
  closeButton.setAttribute("aria-label", "Close");
  // Names this control across the re-render that replaces it, for `refocus`.
  closeButton.setAttribute("data-control", "close");
  applyStyle(closeButton, closeButtonStyles);
  closeButton.addEventListener("click", () => {
    clear();
  });
  card.appendChild(closeButton);

  const visible = paginated ? [lines[state.pageIndex]] : lines;
  /** @type {{ previous?: HTMLButtonElement, next?: HTMLButtonElement }} */
  const navButtons = {};

  if (paginated) {
    // Header row: badge and the problem's first line (usually the file
    // reference) on the left, page navigation on the right (leaving room for
    // the absolute-positioned close button).
    const header = frameDocument.createElement("div");
    applyStyle(header, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      marginBottom: "16px",
      paddingRight: "28px",
    });

    const line = /** @type {string} */ (visible[0]);
    const newlineIndex = line.indexOf("\n");
    const title = newlineIndex === -1 ? line : line.slice(0, newlineIndex);

    const badge = frameDocument.createElement("span");
    applyStyle(badge, {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    });
    setHTML(
      badge,
      `${problemType(type)} in ${linkify(
        highlightFilePath(ansiHTML(encodeHtmlEntity(title))),
      )}`,
    );
    normalizeInlineStyles(badge);

    const nav = frameDocument.createElement("div");
    applyStyle(nav, {
      display: "flex",
      alignItems: "center",
      gap: "12px",
      fontSize: "13px",
      color: "#999999",
    });

    /**
     * @param {string} text button text
     * @param {number} delta page delta
     * @param {string} ariaLabel accessible label
     * @param {string} control name kept across re-renders, for `refocus`
     * @returns {HTMLButtonElement} nav button
     */
    const makeNavButton = (text, delta, ariaLabel, control) => {
      const button = frameDocument.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.setAttribute("aria-label", ariaLabel);
      button.setAttribute("data-control", control);
      applyStyle(button, {
        border: "none",
        background: "transparent",
        // Follow the problem color (red for errors, yellow for warnings).
        color: `#${problemColor(type)}`,
        cursor: "pointer",
        fontSize: "16px",
        lineHeight: "1",
        padding: "0",
      });
      button.addEventListener("click", () => {
        goToPage(state.pageIndex + delta);
      });
      return button;
    };

    const counter = frameDocument.createElement("span");
    counter.textContent = `${state.pageIndex + 1} / ${lines.length}`;
    applyStyle(counter, { color: "#f2f2f2" });

    navButtons.previous = makeNavButton(
      "‹",
      -1,
      "Previous problem",
      "previous",
    );
    navButtons.next = makeNavButton("›", 1, "Next problem", "next");

    nav.appendChild(navButtons.previous);
    nav.appendChild(counter);
    nav.appendChild(navButtons.next);
    header.appendChild(badge);
    header.appendChild(nav);
    card.appendChild(header);
  }

  for (const line of visible) {
    // When paginating, the first line (badge + file reference) already lives
    // in the header; render only the remainder.
    const newlineIndex = line.indexOf("\n");
    const body = paginated
      ? newlineIndex === -1
        ? ""
        : line.slice(newlineIndex + 1)
      : line;

    if (paginated && !body) {
      continue;
    }

    const msg = linkify(
      highlightFilePath(highlightCodeFrame(ansiHTML(encodeHtmlEntity(body)))),
    );
    const div = frameDocument.createElement("div");
    div.style.marginBottom = "20px";
    setHTML(div, paginated ? msg : `${problemType(type)} in ${msg}`);
    normalizeInlineStyles(div);
    card.appendChild(div);
  }

  const hint = frameDocument.createElement("div");
  applyStyle(hint, {
    marginTop: "4px",
    paddingTop: "16px",
    borderTop: "1px solid #465e69",
    color: theme.muted,
    fontSize: "13px",
  });
  hint.textContent = paginated
    ? "Use ‹ › or the arrow keys to navigate. Click outside, press Esc, or fix the code to dismiss."
    : "Click outside, press Esc, or fix the code to dismiss.";
  card.appendChild(hint);

  // Focus reaches into the frame so Escape and the arrow keys work without a
  // click first, and so a screen reader lands on the problem rather than
  // staying where the page was.
  if (state.focusOnRender) {
    state.focusOnRender = false;
    closeButton.focus();
  } else if (refocus) {
    // The same control when this render still has one — a problem set that
    // shrank back to a single page has no navigation left — and the close
    // button otherwise, so focus stays inside the card either way.
    (
      navButtons[/** @type {"previous" | "next"} */ (refocus)] || closeButton
    ).focus();
  }
}

render = renderProblems;

/**
 * @param {"errors" | "warnings"} type problem type
 * @param {(string | import("./problem.js").Problem)[]} problems what to
 * render: a message, or one of webpack's errors or warnings as
 * `stats.toJson()` reports it — a server that sends those to the browser
 * rather than formatting them itself has nothing to convert
 * @param {string=} source who reports them — each source (e.g. this client,
 * the webpack-dev-server client, the runtime error capture) keeps its own
 * slot and the overlay renders the union of every slot
 */
export function showProblems(type, problems, source = "") {
  // Nothing to report is not something to report. Kept as a slot, it made the
  // union non-empty, which put an empty card on the page for the reader to
  // dismiss by hand — and, once another source cleared, left the page covered
  // by an overlay with no problems in it at all.
  if (problems.length === 0) {
    clear(source);

    return;
  }

  const lines = problems.map((problem) =>
    typeof problem === "string" ? problem : problemLine(problem),
  );

  state.problemsBySource[source] = { type, lines };

  const union =
    /** @type {{ type: "errors" | "warnings", lines: string[] }} */
    (computeProblemsUnion());

  // Re-publishing an identical set (e.g. another bundle of a multi-compiler
  // synced) must not reset the page the user is reading.
  const unchanged =
    state.currentProblems !== null &&
    state.frame !== null &&
    // The frame may have been detached without `clear()` (e.g. a framework
    // wiping `document.body`) — an identical set must still re-mount it.
    state.frame.parentNode !== null &&
    state.currentProblems.type === union.type &&
    state.currentProblems.lines.length === union.lines.length &&
    state.currentProblems.lines.every(
      (line, index) => line === union.lines[index],
    );

  state.currentProblems = union;

  if (unchanged) {
    return;
  }

  // Each new problem set starts at its first page.
  state.pageIndex = 0;
  renderProblems();
}

/**
 * @param {unknown} error thrown value
 * @param {string} fallbackMessage fallback message
 */
function handleRuntimeError(error, fallbackMessage) {
  // If the error stack indicates a React error boundary caught the error, do
  // not show the overlay (same heuristic as webpack-dev-server).
  const thrown = /** @type {Error | null | undefined} */ (error);

  if (
    thrown &&
    thrown.stack &&
    thrown.stack.indexOf("invokeGuardedCallbackDev") !== -1
  ) {
    return;
  }

  // A rejection carries whatever it was rejected with, which is often a plain
  // object rather than an `Error`. Wrapping it keeps a message to render, and
  // `cause` keeps the value itself reachable — a `catchRuntimeError` filter
  // deciding on a status code has nowhere else to read it from.
  const wrapped = !(error instanceof Error);
  const errorObject = wrapped
    ? new Error(/** @type {string} */ (error) || fallbackMessage)
    : /** @type {Error} */ (error);

  // Not the constructor's `cause` option: that is ES2022, and this file is
  // compiled to an ES5 baseline for browsers that predate it — where the option
  // is quietly ignored and the filter would find nothing. Defined rather than
  // assigned so it stays non-enumerable, as the option makes it.
  if (wrapped) {
    Object.defineProperty(errorObject, "cause", {
      configurable: true,
      value: error,
      writable: true,
    });
  }

  // `catchRuntimeError` may be a filter function, like in webpack-dev-server.
  const shouldDisplay =
    typeof state.catchRuntimeError === "function"
      ? state.catchRuntimeError(errorObject)
      : true;

  if (!shouldDisplay) {
    return;
  }

  const stack = errorObject.stack ? `\n${errorObject.stack}` : "";
  const message = `Uncaught runtime error: ${errorObject.message}${stack}`;

  // Runtime errors accumulate in their own slot, so they coexist with build
  // problems and clearing the slot resets the accumulation.
  const runtimeSlot = state.problemsBySource.runtime;
  const messages = runtimeSlot ? [...runtimeSlot.lines, message] : [message];

  showProblems("errors", messages, "runtime");

  // When paginating, land on the newest runtime error.
  if (state.currentProblems) {
    goToPage(state.currentProblems.lines.lastIndexOf(message));
  }
}

/**
 * Listen for uncaught errors and unhandled rejections on the page.
 */
function attachRuntimeErrorListeners() {
  if (state.runtimeListenersAttached) {
    return;
  }

  state.runtimeListenersAttached = true;

  window.addEventListener("error", (event) => {
    if (!event.error && !event.message) {
      return;
    }

    handleRuntimeError(event.error, event.message);
  });

  window.addEventListener("unhandledrejection", (event) => {
    handleRuntimeError(event.reason, "Unknown promise rejection reason");
  });
}

/**
 * @param {{ ansiColors?: Record<string, string | string[]>, overlayStyles?: Record<string, string | number>, trustedTypesPolicyName?: string, catchRuntimeError?: boolean | ((error: Error) => boolean), openEditorEndpoint?: string, openEditorToken?: string, paginate?: boolean, id?: string }} options options
 * @returns {{ showProblems: typeof showProblems, clear: typeof clear }} overlay api
 */
export default function configureOverlay(options) {
  if (options.trustedTypesPolicyName) {
    trustedTypesPolicyName = options.trustedTypesPolicyName;
  }

  if (options.openEditorToken !== undefined) {
    openEditorToken = options.openEditorToken;
  }

  if (options.openEditorEndpoint !== undefined) {
    openEditorEndpoint = options.openEditorEndpoint;
  }

  if (options.id) {
    overlayId = options.id;
  }

  if (options.paginate !== undefined) {
    paginate = Boolean(options.paginate);
  }

  if (options.catchRuntimeError !== undefined) {
    state.catchRuntimeError = options.catchRuntimeError;
  }

  if (state.catchRuntimeError) {
    attachRuntimeErrorListeners();
  }

  if (options.ansiColors) {
    for (const color of Object.keys(options.ansiColors)) {
      if (color in colors) {
        colors[color] = options.ansiColors[color];
      }
    }
    setColors(colors);
  }

  if (options.overlayStyles) {
    for (const style of Object.keys(options.overlayStyles)) {
      styles[style] = options.overlayStyles[style];
    }
  }

  if (state.card) {
    applyStyle(state.card, styles);
  }

  return {
    showProblems,
    clear,
  };
}
