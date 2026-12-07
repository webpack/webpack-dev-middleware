---
"webpack-dev-middleware": patch
---

Reuse the strong `ETag` of a file while its version (size, modification time and inode) is unchanged and still in the bounded cache, instead of reading and hashing the whole file for every request, which brings `etag: "strong"` close to the CPU cost of weak ETags.
