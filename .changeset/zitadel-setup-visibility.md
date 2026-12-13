---
"@techsavvyash/heimdall-sdk": patch
---

TypeScript and Go now retry a lookup when ZITADEL briefly returns 404 for a project or application that setup just created. Setup never repeats the create request or saves the client secret twice.
