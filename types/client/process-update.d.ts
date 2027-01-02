/**
 * Whether a payload is this page's bundle's rather than a sibling's, for a
 * multi-compiler whose client was given no `name`: learned from the first
 * payload whose hash is the page's own (the `sync` sent on connect).
 * @param {string=} name compilation name the payload belongs to
 * @param {string=} hash its hash
 * @returns {boolean | undefined} whether it is, or undefined when not yet known
 */
export declare function isOwnBundle(
  name?: string | undefined,
  hash?: string | undefined,
): boolean | undefined;
/**
 * @param {string} hash latest hash from the SSE payload
 * @param {{ reload?: boolean, runtimeLeftOut?: boolean }} options client options
 * @param {string=} name compilation name the payload belongs to
 */
export default function applyUpdate(
  hash: string,
  options: {
    reload?: boolean;
    runtimeLeftOut?: boolean;
  },
  name?: string | undefined,
): void;
