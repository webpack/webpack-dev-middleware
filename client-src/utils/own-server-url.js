/**
 * A rooted path, as an absolute url on this page's own server.
 *
 * A rooted path is how the client names the server that served it — the hot
 * endpoint, `openEditorEndpoint` — and what carries the token there. But
 * `EventSource`, `fetch` and an anchor resolve a path against the document's
 * base url, which a `<base href>` can point at another origin: the token, and
 * the trust put in what comes back, would go there instead. Resolved against
 * the page's own origin, the path reaches the server it was meant for.
 *
 * Anything else is left as it is: an absolute url already says where it is, a
 * protocol-relative one — or what a browser reads as one, `/\` — names another
 * server, and a relative one was written relative on purpose.
 * @param {string} path the path or url
 * @returns {string} an absolute url when `path` is rooted, otherwise `path`
 */
export default function ownServerUrl(path) {
  const origin =
    typeof self !== "undefined" && self.location
      ? self.location.origin
      : undefined;

  // No origin to put in front of the path: `"null"` for a sandboxed frame or
  // a `file:` page, and none at all outside a browser.
  if (
    !/^\/(?![/\\])/.test(path) ||
    typeof origin !== "string" ||
    !/^https?:\/\//i.test(origin)
  ) {
    return path;
  }

  return origin + path;
}
