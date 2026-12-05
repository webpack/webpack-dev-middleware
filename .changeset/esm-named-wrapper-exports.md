---
"webpack-dev-middleware": patch
---

Make `hapiWrapper`, `koaWrapper` and `honoWrapper` importable by name from an ES module, as `import { koaWrapper } from "webpack-dev-middleware"`, which the types already allow. Node.js did not see them as named exports, so such an import threw a `SyntaxError`.
