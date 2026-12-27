---
"webpack-dev-middleware": patch
---

Place the hot client through webpack's `RuntimeEntryPlugin` where webpack has it, which also gives a page with no script of its own a script running the client.
