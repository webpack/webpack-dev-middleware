---
"webpack-dev-middleware": patch
---

Answer a `HEAD` request without opening the file when no `modifyResponseData` is set, and remember the checked file path of a requested url instead of normalizing it again on every request.
