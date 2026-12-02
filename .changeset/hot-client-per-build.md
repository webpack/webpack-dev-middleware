---
"webpack-dev-middleware": patch
---

Start the hot client only in a page or a web worker, so a universal build runs quietly in Deno and Bun as it does in Node, instead of failing to connect there. Decide in each build which entry points need the client, from the entries the build really has, so an `entry` function, an alias and entries other plugins add are seen as they are, and a child compiler's compilation gets none. `hot` no longer throws with Rspack, which has no `webpack.dependencies` for the worker hook.
