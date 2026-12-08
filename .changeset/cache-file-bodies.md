---
"webpack-dev-middleware": patch
---

Keep the bodies of served files between requests, for each version of a file (its path, size, modification time and inode), instead of reading them again for every request: a file system's `readFile` hands back a fresh copy each time, and allocating and collecting it was most of what serving a file cost. Files up to 16 MiB are kept, 64 MiB of them together, least recently used first out, and all of them are dropped with every build. Server CPU per request falls by 10% for a 1 KiB file, 17% for 50 KiB, and 62% for 500 KiB, which is no longer streamed in 64 KiB chunks. A larger file is still streamed where the file system can stream, and read with `readFileSync` where it cannot, and with `modifyResponseData`, which may change the body it is handed, files are read for each request as before.
