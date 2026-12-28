---
"webpack-dev-middleware": patch
---

Leave the hot client out of entry points that build no JavaScript, such as a stylesheet or an asset, so no script nobody loads is emitted for them.
