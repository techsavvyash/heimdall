---
"@techsavvyash/heimdall-sdk": patch
---

TypeScript now shares the application's Effect runtime through a required peer (`>=4.1.4 <4.3.0`). This fixes `yield* Heimdall` failing with TS2345 on Effect 4.2.2. If your package manager does not install required peers, add a compatible `effect` dependency even when using the Promise client.
