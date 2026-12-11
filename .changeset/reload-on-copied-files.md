---
"webpack-dev-middleware": minor
---

Reload the page when a rebuild changes a file copied to the output as it is, with webpack's `output.copy`, copy-webpack-plugin or any asset marked `copied`. No module changes with such a file and the hash can stay as it was, so the page was left on the old one. `apply: "hmr-only"` says which files changed instead, and `apply: "nothing"` leaves the page alone.
