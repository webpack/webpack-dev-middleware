---
"webpack-dev-middleware": minor
---

Add a `lazy-compiling` action: a server that serves webpack's lazy compilation publishes it, with the names of the modules, when a build starts because the page started using modules lazy compilation had left out. The bundled client names them in its building badge, as "Compiling ./src/pages/settings.js…", until that compilation's build finishes, so a page waiting on them does not look broken. The new client option `lazyCompilation` (default `true`) turns the badge off.
