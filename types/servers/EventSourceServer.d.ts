/** @import { IncomingMessage } from "node:http" */
/** @import { ServerResponse } from "../middleware.js" */
/** @import { Logger, EventStream, StreamClient, CorsOption } from "../hot.js" */
export { createEventStream };
import type { Logger, EventStream, CorsOption } from "../hot.js";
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
