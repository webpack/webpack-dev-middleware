---
"webpack-dev-middleware": patch
---

Serve a file from memfs's own buffer, without a copy, instead of reading it for every request: memfs's `readFile` copies the file each time, and allocating and collecting that copy cost more than the rest of the request, and a file over 64 KiB was streamed in 64 KiB chunks on top of that. Server CPU per request falls by about 10% for a 1 KiB file, 25% for 50 KiB and 70% for 500 KiB. memfs's internals are used only where they are, and only while the file is still the version just stat'ed and readable; otherwise, and with `modifyResponseData`, which may change the body it is handed, files are read as before.
