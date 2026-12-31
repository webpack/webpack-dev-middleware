---
"webpack-dev-middleware": patch
---

Serve a file that an earlier session or a production build left on disk under the same name when `writeToDisk` is a function. webpack found the copy on disk, took a file named by its content hash for one it had already written and skipped it, so it was missing from memory and answered with `404`.
