export = createEventStream;
/**
 * @param {number} heartbeat heartbeat interval in milliseconds
 * @param {Logger} logger logger
 * @param {CorsOption=} cors which origins may read the stream, the local ones by default
 * @param {(string | false)=} token the token the endpoint requires, or false for none
 * @returns {EventStream} event stream
 */
declare function createEventStream(
  heartbeat: number,
  logger: Logger,
  cors?: CorsOption | undefined,
  token?: (string | false) | undefined,
): EventStream;
declare namespace createEventStream {
  export { createEventStream };
}
import type { Logger } from "../hot.js";
import type { CorsOption } from "../hot.js";
import type { EventStream } from "../hot.js";
