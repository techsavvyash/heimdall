FROM ghcr.io/zitadel/zitadel:v4.19.4@sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b AS issuer
FROM node:24.13.1-alpine3.23@sha256:4f696fbf39f383c1e486030ba6b289a5d9af541642fc78ab197e584a113b9c03 AS javascript
FROM postgres:17.11-alpine@sha256:3540c0362c809df084ffac0ae69fe794515f9de92692f02178bcdce0ef0302ac AS database
FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS bindings-go

WORKDIR /workspace/sdk/go
COPY sdk/go/go.mod sdk/go/go.sum ./
RUN go mod download
COPY sdk/go/internal/ ./internal/
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/worker-go ./internal/binding/testdata/worker

FROM javascript AS bindings-node
WORKDIR /workspace
ENV CI=true
RUN npm install --global pnpm@12.10.1
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY scripts/install-hooks.mjs ./scripts/install-hooks.mjs
COPY sdk/typescript/package.json ./sdk/typescript/package.json
COPY examples/ledger/package.json ./examples/ledger/package.json
COPY docs/package.json ./docs/package.json
RUN pnpm --filter @techsavvyash/heimdall-sdk... install --frozen-lockfile
COPY sdk/typescript/src/ ./sdk/typescript/src/
COPY sdk/typescript/tsconfig*.json ./sdk/typescript/
COPY sdk/typescript/test/fixtures/binding-worker.ts ./sdk/typescript/test/fixtures/binding-worker.ts
RUN pnpm --filter @techsavvyash/heimdall-sdk --prod deploy --legacy /out/sdk/typescript
RUN pnpm --filter @techsavvyash/heimdall-sdk exec rolldown test/fixtures/binding-worker.ts \
    --platform node --format esm --external pg --file /out/sdk/typescript/worker.mjs

# Copy the PostgreSQL filesystem without inheriting its VOLUME, EXPOSE or entrypoint.
FROM scratch AS issuer-lab
COPY --from=database / /
COPY --from=issuer /app/zitadel /usr/local/bin/zitadel
COPY --from=javascript /usr/local/bin/node /usr/local/bin/node

ENV PATH=/usr/local/bin:/usr/bin:/bin
WORKDIR /app
COPY deploy/verification/versions.json deploy/verification/versions.json
COPY tests/issuer/*.mjs tests/issuer/
COPY tests/issuer/Dockerfile tests/issuer/Dockerfile
USER 70:70
RUN ["node", "--test", "tests/issuer/process-stack.test.mjs"]
ENTRYPOINT ["node", "tests/issuer/probe.mjs", "--process"]

FROM issuer-lab AS qualification
COPY --from=bindings-node /out/ ./
COPY --from=bindings-go /out/worker-go ./worker-go
COPY tests/bindings/*.mjs tests/bindings/
COPY contracts/persistence/bindings/0001.sql contracts/persistence/bindings/0001.sql
COPY <<'NODE' /app/qualification.mjs
import { spawn } from "node:child_process";
import { once } from "node:events";

const stages = [
  ["issuer", "tests/issuer/probe.mjs"],
  ["cross-SDK binding", "tests/bindings/probe.mjs"],
];
const bindingDiagnostic =
  /^Binding qualification failed (?:runtime error|Binding worker failed to exit cleanly|(?:ts|go) (?:worker ended or timed out at )?(?:begin|issue|verify|reserve|finish|bind|rotate|revoke)(?: result category)?)$/;
let active;
let interrupted = false;
function stop() {
  if (interrupted) return;
  interrupted = true;
  const child = active;
  child?.kill("SIGTERM");
  setTimeout(() => child?.kill("SIGKILL"), 20_000).unref();
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
const deadline = setTimeout(stop, 12 * 60_000);
try {
  for (const [label, script] of stages) {
    let passed = false;
    let diagnostics = "";
    try {
      active = spawn(process.execPath, [script, "--process"], {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        stdio: ["ignore", "inherit", "pipe"],
      });
      active.stderr.setEncoding("utf8").on("data", (chunk) => {
        diagnostics += chunk.slice(0, 4096 - diagnostics.length);
      });
      const [code] = await once(active, "close");
      passed = code === 0 && !interrupted;
    } finally {
      active = undefined;
    }
    if (!passed) {
      const safe = label === "cross-SDK binding"
        ? diagnostics.split("\n").find((line) => bindingDiagnostic.test(line))
        : undefined;
      console.error(safe ?? `The ${label} qualification did not complete successfully.`);
      process.exitCode = 1;
      break;
    }
  }
} catch {
  console.error("The qualification worker could not start.");
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
}
NODE
ENTRYPOINT ["node", "/app/qualification.mjs"]
