---
"webpack-dev-middleware": major
---

Build the types with TypeScript 7.1. `Options`, `API`, `Context` and the other types are now imported from `webpack-dev-middleware/types/middleware` instead of the entry point (`middleware.Options`), and are exact types or `unknown` where they were `any`.
