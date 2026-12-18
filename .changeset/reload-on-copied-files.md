---
"webpack-dev-middleware": minor
---

Reload the page when you change a file copied to the output as it is (webpack's `output.copy`, copy-webpack-plugin, Rspack's `CopyRspackPlugin` or any asset marked `copied`) or an HTML entry point. No module update carries such a change and the hash can stay as it was, so the page was left as it was. It is judged by the files that started the rebuild, so a copied file a plugin writes anew on every build does not reload the page on every edit. `apply: "hmr-only"` says which files changed instead, and `apply: "nothing"` leaves the page alone.
