/** @import { Server as HttpServer, IncomingMessage } from "node:http" */
/** @import { Duplex } from "node:stream" */
/** @import { WebSocket } from "ws" */
/** @typedef {typeof import("ws").WebSocketServer} WsServerConstructor */
/** @import { Logger, ClientStream, CorsOption, PassedOptions } from "../hot.js" */
export { WS_DEFAULT_HEARTBEAT };
export { createWebSocketStream };
export type WsServerConstructor = typeof import("ws").WebSocketServer;
import type {
  Logger,
  ClientStream,
  CorsOption,
  PassedOptions,
} from "../hot.js";
declare const WS_DEFAULT_HEARTBEAT: number;
/**
 * A client stream carried over WebSocket rather than Server-Sent Events. It
 * answers the same calls as `createEventStream`, so `createHot` does not know
 * which of them it is publishing to.
 * @param {object} options options
 * @param {string} options.path the path the endpoint is served at
 * @param {number} options.heartbeat heartbeat interval in milliseconds
 * @param {CorsOption=} options.cors which origins may connect, the local ones by default
 * @param {(string | false)=} options.token the token the endpoint requires, or false for none
 * @param {PassedOptions=} options.ws options for the `ws` server; a `port` or a `server` gives it one of its own
 * @param {Logger} logger logger
 * @returns {ClientStream} client stream
 */
declare function createWebSocketStream(
  {
    path,
    heartbeat,
    cors,
    token,
    ws: wsOptions,
  }: {
    path: string;
    heartbeat: number;
    cors?: CorsOption | undefined;
    token?: (string | false) | undefined;
    ws?: PassedOptions | undefined;
  },
  logger: Logger,
): ClientStream;
