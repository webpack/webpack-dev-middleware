---
"webpack-dev-middleware": patch
---

Read files up to 64 KiB whole, with one `readFile` call, instead of streaming them, which takes about 20% less CPU per request for typical development assets, and up to 46% less with `etag: "strong"`. `modifyResponseData` gets such a file as a `Buffer`, as its type already allowed. A buffer body is no longer sent through Express's own `res.send`, so Express adds no `ETag` of its own to it.
