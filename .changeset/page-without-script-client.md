---
"webpack-dev-middleware": patch
---

Give the hot client to an HTML entry point with no script of its own, such as a page of markup only or one linking only a stylesheet, so its edits reach the browser. It works from webpack 5.114.5, which loads the entry points such a page depends on: one holding the client is added for it.
