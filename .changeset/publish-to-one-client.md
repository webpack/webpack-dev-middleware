---
"webpack-dev-middleware": minor
---

Publish to one client with `publish(payload, client)`, on the instance and on `context.hot`, and subscribe to every message in the browser with `subscribe(handler, { all: true })`. A `client` given as `undefined` or `null` sends nothing rather than sending to every client. `publishTo(client, payload)` and `subscribeAll(handler)` still work and are deprecated, to be removed in the next major release.
