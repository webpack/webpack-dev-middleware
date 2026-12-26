---
"webpack-dev-middleware": patch
---

Answer the requests waiting on a build that fails outright (an error passed to the watch callback rather than one in the stats, such as `Conflict: Multiple chunks emit assets to the same filename`) instead of leaving them, and `waitUntilValid` callbacks, waiting forever. They are passed on, since there is nothing to serve, and the next build starts the wait again.
