---
"webpack-dev-middleware": patch
---

Copy the modules webpack's logger requires into the built client, so a client built with webpack 5.114 or later no longer fails to bundle with "Module not found".
