---
"webpack-dev-middleware": minor
---

Choose which entry points get the hot client with `hot.entries`: a list of names, or a function called with each entry point's name. Leave out a service worker, which otherwise gets the client and, once `splitChunks` moves the client into a shared chunk, never runs.
