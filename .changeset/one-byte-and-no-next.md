---
"webpack-dev-middleware": patch
---

Send `Content-Length: 1`, not `0`, for a one-byte file and for the range `bytes=0-0`, and cut a body read without streams to the requested range. Answer a request the middleware does not serve with `404`, and an error with its status, when it is mounted with no `next`, as `http.createServer(instance)`, instead of failing with `500`.
