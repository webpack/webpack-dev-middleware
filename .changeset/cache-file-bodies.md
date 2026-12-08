---
"webpack-dev-middleware": patch
---

Serve files without reading a copy of them for every request, and keep them in less memory.

- In the middleware's own in-memory file system, a file is now kept as the `Buffer` webpack wrote, rather than a copy of it in a buffer up to twice its size, and it is served as it is, with nothing read or copied. Memory held for the output falls by about a third, and a later write to a file never changes the buffer webpack handed over. Once its `readFile` or `createReadStream` is replaced, files are read through them as before.
- From any other file system, the bodies of served files are kept between requests, for each version of a file (its path, size, modification time and inode): up to 16 MiB each, 64 MiB together, least recently used first out, and all dropped with every build. A larger file is still streamed where the file system can stream, and read with `readFileSync` where it cannot.

Server CPU per request falls by 19% for a 1 KiB file, 20% for 50 KiB, and 49% for 500 KiB, which is no longer streamed in 64 KiB chunks. With `modifyResponseData`, which may change the body it is handed, files are read for each request as before.
