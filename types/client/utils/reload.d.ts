/**
 * @returns {boolean} whether the page is on its way out
 */
export declare function isUnloading(): boolean;
/**
 * Reload the page. While it looks like the page is leaving, the reload is held
 * until that turns out to be wrong rather than performed or thrown away.
 * Isolated so tests can stub it — `window.location` is not configurable in
 * modern jsdom.
 */
export default function reloadPage(): void;
/**
 * Reload the page when one of its workers asks to, because an update it could
 * not apply needs the page loaded again.
 * @param {() => boolean} shouldReload whether this page's client reloads when an update cannot be applied
 */
export declare function listenForWorkerReloads(
  shouldReload: () => boolean,
): void;
