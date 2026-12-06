---
"webpack-dev-middleware": patch
---

fix: add the hot client to a build with no entry point, as `entry: {}`, as an entry every entry point gets, which 8.7.0 had stopped doing. Rspack, which panics on an entry added to a build that has none, is left without one as before.
