---
"webpack-dev-middleware": patch
---

Give the hot client to the scripts an HTML entry point loads rather than to the page itself. With `output.html`, the client added to the page made it emit a script under the name the page's own script already had, and the build never finished.
