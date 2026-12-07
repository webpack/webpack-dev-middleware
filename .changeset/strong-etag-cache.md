---
"webpack-dev-middleware": patch
---

Reuse the strong `ETag` of a file while its version (size, precise modification time and inode) is unchanged, still in the bounded cache and from the current build, instead of reading and hashing the whole file for every request, which brings `etag: "strong"` close to the CPU cost of weak ETags.
