---
"webpack-dev-middleware": minor
---

Reload the page when a rebuild changes a file copied to the output as it is (webpack's `output.copy`, copy-webpack-plugin, Rspack's `CopyRspackPlugin` or any asset marked `copied`) or an HTML entry point. No module update carries such a change and the hash can stay as it was, so the page was left as it was. Copied files are compared by content, so one copied again unchanged on every build does not reload the page. `apply: "hmr-only"` says which files changed instead, and `apply: "nothing"` leaves the page alone.
