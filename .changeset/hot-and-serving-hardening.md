---
"webpack-dev-middleware": patch
---

Fix requests that could end the dev server process, or leave it holding files, streams and hot clients until it ran out of them, and tighten the origin checks on the hot endpoint:

- `attach(server)` closes an upgrade for a path other than `hot.path` that no other `upgrade` listener answers, instead of letting a reset on it crash the process.
- `honoWrapper` passes on a WebSocket handshake `@hono/node-server` has no response for, instead of crashing; hands `onConnect` listeners `req.headers`; and forgets a hot client that hangs up behind another wrapper, or that a listener ends with `client.end()`.
- The Server-Sent Events endpoint does not register a request pipelined behind the stream or an HTTP/2 stream already reset, and drops a client an `onConnect` listener ends or throws on.
- A `HEAD` request, and a body `modifyResponseData` replaces, close the file they opened; a response whose client went away (an HTTP/2 reset, or a request waiting on a build) closes its file instead of piping into it.
- A strong `ETag` that fails to read is answered `500` instead of crashing the process, and is hashed without holding the file in memory; any other failure while serving a file is answered rather than left unhandled. The tag is always that of the whole file, so a `206` carries the same one as a `200`, and a body that changed after it was tagged is cut off rather than sent under it.
- A same-origin WebSocket handshake over TLS has to come from an `https:` origin.
- The hot client resolves a rooted hot endpoint and `openEditorEndpoint` against the page's own origin rather than a `<base href>`, so the token is not sent to another host.
