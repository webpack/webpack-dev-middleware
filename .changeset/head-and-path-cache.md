---
"webpack-dev-middleware": patch
---

Answer a `HEAD` request without opening the response body when no `modifyResponseData` is set and the file system can stream (an uncached strong `ETag` still reads the file), and remember the checked file path of a requested url instead of normalizing it again on every request.
