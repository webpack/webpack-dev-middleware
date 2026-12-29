---
"webpack-dev-middleware": minor
---

Reload the page when a file copied to the output as it is (webpack's `output.copy`, copy-webpack-plugin, or any asset marked `copied`) is new, or the file it is copied from changed. No module update carries such a change and the hash can stay as it was, so the page was left as it was.
