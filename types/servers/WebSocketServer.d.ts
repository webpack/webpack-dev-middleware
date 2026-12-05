export = createWebSocketStream;
/**
 * A client stream carried over WebSocket rather than Server-Sent Events. It
 * answers the same calls as `createEventStream`, so `createHot` does not know
 * which of them it is publishing to.
 * @param {object} options options
 * @param {string} options.path the path the endpoint is served at
 * @param {number} options.heartbeat heartbeat interval in milliseconds
 * @param {CorsOption=} options.cors which origins may connect, the local ones by default
 * @param {(string | false)=} options.token the token the endpoint requires, or false for none
 * @param {Record<string, EXPECTED_ANY>=} options.ws options for the `ws` server; a `port` or a `server` gives it one of its own
 * @param {Logger} logger logger
 * @returns {ClientStream} client stream
 */
declare function createWebSocketStream(
  {
    path,
    heartbeat,
    cors,
    token,
    ws,
  }: {
    path: string;
    heartbeat: number;
    cors?: CorsOption | undefined;
    token?: (string | false) | undefined;
    ws?: Record<string, EXPECTED_ANY> | undefined;
  },
  logger: Logger,
): ClientStream;
declare namespace createWebSocketStream {
  export {
    WS_DEFAULT_HEARTBEAT,
    createWebSocketStream,
    WsServerConstructor,
    EXPECTED_ANY,
  };
}
import type { CorsOption } from "../hot.js";
import type { Logger } from "../hot.js";
import type { ClientStream } from "../hot.js";
declare const WS_DEFAULT_HEARTBEAT: number;
type WsServerConstructor = typeof import("ws").WebSocketServer;
type EXPECTED_ANY = any;
