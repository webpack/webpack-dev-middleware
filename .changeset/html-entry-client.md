---
"webpack-dev-middleware": patch
---

Give the hot client to the scripts an HTML entry point loads rather than to the page itself, also when `hot.entries` names the page. With `output.html`, the client added to the page made it emit a script under the name its own script already had, and the first build never finished.
