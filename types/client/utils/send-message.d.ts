/**
 * Announce what the client just handled to whoever else is on the page, so a
 * plugin or a framework's dev tooling can follow a build without reaching into
 * this module. The `webpack` prefix and the payloads match what
 * webpack-dev-server's client has always posted, because the consumers of
 * these messages are the same ones.
 * @param {string} type message type, without the `webpack` prefix
 * @param {unknown=} data payload
 */
declare function sendMessage(type: string, data?: unknown | undefined): void;
export default sendMessage;
declare namespace sendMessage {
  var raw: (message: unknown) => void;
}
