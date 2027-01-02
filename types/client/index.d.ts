export type LogLevel = import("./utils/log.js").LogLevel;
export type OverlayOptions = {
  /**
   * show build errors in the overlay
   */
  errors?: (boolean | ((error: string) => boolean)) | undefined;
  /**
   * show build warnings in the overlay
   */
  warnings?: (boolean | ((warning: string) => boolean)) | undefined;
  /**
   * show uncaught runtime errors and unhandled rejections in the overlay
   */
  runtimeErrors?: (boolean | ((error: Error) => boolean)) | undefined;
  /**
   * Trusted Types policy name used for the overlay's HTML
   */
  trustedTypesPolicyName?: string | undefined;
  /**
   * overrides for the overlay card CSS
   */
  styles?: Record<string, string | number> | undefined;
  /**
   * overrides for ANSI → HTML color mapping
   */
  ansiColors?: Record<string, string | string[]> | undefined;
  /**
   * endpoint the overlay calls (GET `?fileName=file:line:column`) when a file reference is clicked; empty disables it
   */
  openEditorEndpoint?: string | undefined;
  /**
   * show one problem at a time with prev/next navigation
   */
  paginate?: boolean | undefined;
  /**
   * id of the overlay element, for a package embedding this overlay that has its own id to keep
   */
  id?: string | undefined;
};
export type ApplyMode = "hmr" | "hmr-only" | "reload" | "nothing";
export type ConnectOptions = {
  /**
   * how many times to reconnect before giving up
   */
  retries?: number | undefined;
  /**
   * how long silence is tolerated before reconnecting, in milliseconds — Server-Sent Events only
   */
  timeout?: number | undefined;
};
export type ClientOptions = {
  /**
   * how the events are carried, matching the server's `hot.transport`
   */
  transport: "sse" | "ws";
  /**
   * endpoint path
   */
  path: string;
  /**
   * what a build does to the page
   */
  apply: ApplyMode;
  /**
   * whether to connect when the entry runs, and how the connection is held open
   */
  connect: boolean | ConnectOptions;
  /**
   * enable the in-page error overlay (same value shape as webpack-dev-server's `client.overlay`)
   */
  overlay: boolean | OverlayOptions;
  /**
   * prefix of the page-url parameters that override `apply` for one page
   */
  pageParamPrefix: string;
  /**
   * logger level
   */
  logging: LogLevel;
  /**
   * what to label messages with in the console
   */
  loggerName?: string | undefined;
  /**
   * limit updates to this compilation name
   */
  name: string;
  /**
   * the secret the endpoint requires, when it requires one, put on the connection url — empty when it requires none
   */
  token: string;
  /**
   * show an indicator while a rebuild is in progress — `true` and `"circular"` a small badge, `"linear"` a thin bar across the top of the viewport
   */
  progress: boolean | "circular" | "linear";
  /**
   * show which modules a build compiles because the page started using them, under lazy compilation
   */
  lazyCompilation: boolean;
  /**
   * load the page again when a file copied to the output is new or its source changed
   */
  copied: boolean;
};
export type MessageListener = (event: { data: string }) => void;
export type CustomOverlay = {
  /**
   * show the problems of a build
   */
  showProblems: (type: "errors" | "warnings", lines: string[]) => void;
  /**
   * hide the ones of a source, those of a build for an empty one
   */
  clear: (source?: string) => void;
};
export type HMRPayload = {
  name?: string;
  errors: string[];
  warnings: string[];
  hash: string;
  time?: number;
  action?: string;
  file?: string;
  percent?: number;
  message?: string;
  modules?: string[];
  changedFiles?: string[];
};
/**
 * @param {Record<string, string>} overrides overrides
 */
export declare function setOptionsAndConnect(
  overrides: Record<string, string>,
): void;
/**
 * Close the SSE connection for the current path and stop reconnecting. A
 * later `setOptionsAndConnect` call opens a fresh connection.
 */
export declare function disconnect(): void;
/**
 * Hand the messages from the server to a handler of your own: those whose
 * `action` this client does not act on itself, or with `{ all: true }` every
 * one of them.
 * @param {(obj: HMRPayload) => void} handler called with each message
 * @param {{ all?: boolean }=} options `all` for every message, not only those this client does not act on
 */
export declare function subscribe(
  handler: (obj: HMRPayload) => void,
  options?:
    | {
        all?: boolean;
      }
    | undefined,
): void;
/**
 * @deprecated Use `subscribe(handler, { all: true })` instead.
 * @param {(obj: HMRPayload) => void} handler called for every incoming HMR message
 */
export declare function subscribeAll(handler: (obj: HMRPayload) => void): void;
/**
 * @param {CustomOverlay} customOverlay replacement for the default error overlay
 */
export declare function useCustomOverlay(customOverlay: CustomOverlay): void;
