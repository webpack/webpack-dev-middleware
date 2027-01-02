export type LogLevel =
  false | true | "none" | "error" | "warn" | "info" | "log" | "verbose";
/**
 * @param {LogLevel} level log level (or `false` for off, `true` for default)
 */
export declare function setLogLevel(level: LogLevel): void;
/**
 * @param {string=} name what to label messages with
 */
export declare function setLogName(name?: string | undefined): void;
export declare const log: {
  /**
   * @param {...unknown} args what to log
   */
  error: (...args: unknown[]) => void;
  /**
   * @param {...unknown} args what to log
   */
  warn: (...args: unknown[]) => void;
  /**
   * @param {...unknown} args what to log
   */
  info: (...args: unknown[]) => void;
  /**
   * @param {...unknown} args what to log
   */
  log: (...args: unknown[]) => void;
  /**
   * @param {...unknown} args what to log
   */
  groupCollapsed: (...args: unknown[]) => void;
  groupEnd: () => void;
};
