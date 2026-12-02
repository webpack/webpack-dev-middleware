---
"webpack-dev-middleware": patch
---

perf: serve requests with less repeated work. A compilation's public and output paths are templated once rather than on every request, a request that is not for the `hot` endpoint is told so without parsing its url, and `hot` keeps each build's payloads instead of its stats, formatting a build's problems once rather than again for every client that connects.
