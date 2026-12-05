---
"webpack-dev-middleware": patch
---

Hot-update the fix after a build error instead of reloading the page: an error thrown while applying an update now reloads only when no newer build waits to be applied.
