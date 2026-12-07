---
"webpack-dev-middleware": patch
---

Compare file versions for the strong `ETag` cache by the precise modification time (`mtimeMs`) where the file system has it, and empty that cache with every build, so two writes within the same millisecond, or a file system with coarse timestamps, cannot leave an outdated tag in use.
