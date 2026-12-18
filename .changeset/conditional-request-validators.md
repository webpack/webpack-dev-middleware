---
"webpack-dev-middleware": patch
---

Follow RFC 9110 for conditional requests: `If-Range` serves a range only on an exact strong `ETag` or an exact `Last-Modified` match, `If-Match: *` succeeds without an `ETag`, and `If-Unmodified-Since` is ignored without a `Last-Modified`.
