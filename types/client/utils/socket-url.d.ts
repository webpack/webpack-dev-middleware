/**
 * Where the runtime connects, when the page has to work it out for itself.
 *
 * A plain `path` is enough whenever the endpoint is on the page's own origin,
 * which is the usual case. It is not enough behind a proxy, on another host,
 * or on a socket listening on a port of its own: there the parts that differ
 * have to be said, and the parts that do not have to come from wherever the
 * page happens to be — which is known in the browser and nowhere else.
 *
 * So the parts arrive as given and are resolved here, against `self.location`.
 */
export type PathSpec = {
  protocol?: string;
  hostname?: string;
  port?: string | number;
  pathname?: string;
  username?: string;
  password?: string;
};
/**
 * Assemble a url from its parts. `new URL()` cannot be used for this: it has
 * no way to say "host unknown, resolve it later", and it re-encodes
 * credentials that are already encoded.
 * @param {{ protocol?: string, username?: string, password?: string, hostname?: string, port?: string, pathname?: string }} parts url parts
 * @returns {string} the url
 */
export declare function formatUrl(parts: {
  protocol?: string;
  username?: string;
  password?: string;
  hostname?: string;
  port?: string;
  pathname?: string;
}): string;
/**
 * Resolve a path spec into the url to connect to.
 * @param {PathSpec} spec the parts that were given
 * @param {string} fallbackPathname the endpoint's path, when the spec names none
 * @param {("sse" | "ws")=} transport which transport will use the url
 * @returns {string} the url
 */
export default function resolveSocketUrl(
  spec: PathSpec,
  fallbackPathname: string,
  transport?: ("sse" | "ws") | undefined,
): string;
