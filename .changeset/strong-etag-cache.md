---
"webpack-dev-middleware": patch
---

Compute a strong `ETag` once per version of a file instead of reading and hashing the whole file for every request, which brings `etag: "strong"` close to the CPU cost of weak ETags.
