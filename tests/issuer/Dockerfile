FROM ghcr.io/zitadel/zitadel:v4.19.4@sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b AS issuer
FROM openfga/openfga:v1.22.0@sha256:9cf9a20af32a40434cd3a788c429879439ee9ea9abf65c9c200ee17cd43f769e AS openfga
FROM node:24.13.1-alpine3.23@sha256:4f696fbf39f383c1e486030ba6b289a5d9af541642fc78ab197e584a113b9c03 AS javascript
FROM postgres:17.11-alpine@sha256:3540c0362c809df084ffac0ae69fe794515f9de92692f02178bcdce0ef0302ac AS database
FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS bindings-go

WORKDIR /workspace/sdk/go
COPY sdk/go/go.mod sdk/go/go.sum ./
RUN go mod download
COPY sdk/go/internal/ ./internal/
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/worker-go ./internal/binding/testdata/worker

FROM bindings-go AS identity-go
COPY sdk/go/ ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/heimdall-migrate ./cmd/heimdall-migrate
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/identity-go ./testdata/identity-worker
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/model-compiler ./testdata/model-compiler
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/spiffe-host ./testdata/spiffe-host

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

FROM bindings-node AS identity-node
COPY sdk/typescript/rolldown.config.ts ./sdk/typescript/rolldown.config.ts
RUN pnpm --filter @techsavvyash/heimdall-sdk exec rolldown -c
# The workers run inside the SDK package, so they supply the host peer that
# production-only deploy omits. Verify the staged imports before starting the lab.
RUN cp -RL sdk/typescript/node_modules/effect /out/sdk/typescript/node_modules/ \
    && cp -R sdk/typescript/dist /out/sdk/typescript/ \
    && cd /out/sdk/typescript \
    && node --input-type=module -e 'await import("effect/ManagedRuntime"); await import("@techsavvyash/heimdall-sdk/effect")'
COPY sdk/typescript/test/fixtures/identity-worker.mjs sdk/typescript/test/fixtures/authority-worker.mjs sdk/typescript/test/fixtures/policy-*.mjs sdk/typescript/test/fixtures/operations-*.mjs /out/sdk/typescript/test/fixtures/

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
ENV HEIMDALL_TEST_IDENTITY_MIGRATE=/app/heimdall-migrate
COPY --from=openfga /openfga /usr/local/bin/openfga
COPY --from=identity-node /out/ ./
COPY --from=bindings-go /out/worker-go ./worker-go
COPY --from=identity-go /out/heimdall-migrate ./heimdall-migrate
COPY --from=identity-go /out/identity-go ./identity-go
COPY --from=identity-go /out/model-compiler ./model-compiler
COPY --from=identity-go /out/spiffe-host ./spiffe-host
COPY tests/bindings/*.mjs tests/bindings/
COPY tests/identity/*.mjs tests/identity/
COPY tests/acceptance/evidence.mjs tests/acceptance/
COPY deploy/local/database.mjs deploy/local/database.mjs
COPY contracts/persistence/ contracts/persistence/
COPY contracts/requirements/v0.6.json contracts/requirements/v0.6.json
COPY contracts/fixtures/tenant-model-v1.json contracts/fixtures/resource-model-v1.json contracts/fixtures/policy-stack.json contracts/fixtures/
COPY contracts/fixtures/workspace-role-policy.json contracts/fixtures/permission-batch-v1.json contracts/fixtures/portable-policy.json contracts/fixtures/portable-policy.yaml contracts/fixtures/
COPY examples/ledger/schema.sql examples/ledger/
COPY examples/support/schema.sql examples/support/
COPY <<'NODE' /app/qualification.mjs
import { spawn } from "node:child_process";
import { once } from "node:events";

const issuerDiagnostic =
  /^Issuer qualification failed at (?:startup|provisioning|human|machine|projection|cleanup|restart|deadline)(?![\s\S])/;
const bindingDiagnostic =
  /^Binding qualification failed (?:runtime error|Binding worker failed to exit cleanly|Unexpected issuer key search result|Projected fixture key belongs to a different registration|Created fixture key was never visible|Issuer fixture machine grant failed|(?:ts|go) (?:worker ended or timed out at )?(?:begin|issue|verify|reserve|finish|bind|rotate|revoke)(?: result category)?)$/;
const identityDiagnostic =
  /^Identity qualification failed at (?:setup|graph|issuer|cutover|identity|admissions|timeouts|cutoffs(?: (?:session|subject|client))?|immediate revocation (?:browser|native|cli|in-flight browser work)|audit|cleanup)(?![\s\S])/;
const authorityDiagnostic =
  /^Authority qualification failed at (?:setup|graph|issuer|cutover|configure|workspaces|registration|tasks|rotation|cutoffs|directions|lineage|instructions|depth|exact-deadline contract|bearer cutoff|incompatible profile activation|audit|cleanup)(?![\s\S])/;
const policyDiagnostic =
  /^Policy qualification failed at (?:startup|issuer|cutover|migrations|workspaces|initialize|snapshots|roles|resources|outbound|lifecycle|role-profiles|resource-profiles|products|audit|cleanup)(?![\s\S])/;
const operationsDiagnostic =
  /^Operations qualification failed at (?:startup|issuer|cutover|migrations|decisions|outage|lifecycle|receipts|replay|cleanup)(?![\s\S])/;
const stages = [
  { label: "issuer", script: "tests/issuer/probe.mjs", diagnostic: issuerDiagnostic },
  { label: "cross-SDK binding", script: "tests/bindings/probe.mjs", diagnostic: bindingDiagnostic },
  { label: "public identity", script: "tests/identity/probe.mjs", diagnostic: identityDiagnostic, evidence: identityEvidence },
  { label: "public authority", script: "tests/identity/authority.mjs", diagnostic: authorityDiagnostic, evidence: authorityEvidence },
  { label: "public policy", script: "tests/identity/policy.mjs", diagnostic: policyDiagnostic, evidence: policyEvidence },
  { label: "policy contract", script: "tests/identity/policy-contract.mjs", evidence: policyContractEvidence },
  { label: "operations", script: "tests/identity/operations.mjs", diagnostic: operationsDiagnostic, evidence: operationsEvidence },
];

function identityEvidence(output) {
  const line = output.endsWith("\n") ? output.slice(0, -1) : output;
  if (line.includes("\n") || line.includes("\r")) return;
  try {
    const { checks, observations } = JSON.parse(line).identityProof;
    if (!Number.isSafeInteger(checks) || checks < 1000 || observations !== 228) return;
    const expected = JSON.stringify({
      identityProof: {
        pairs: ["ts-ts", "ts-go", "go-ts", "go-go"],
        profiles: ["browser", "native", "cli"],
        checks,
        observations,
      },
    });
    if (line === expected) return expected;
  } catch {
    // A missing or malformed proof fails the stage without exposing its output.
  }
}

function authorityEvidence(output) {
  const line = output.endsWith("\n") ? output.slice(0, -1) : output;
  if (line.includes("\n") || line.includes("\r")) return;
  try {
    const { checks, decisions, events, observations } = JSON.parse(line).authorityProof;
    if (![checks, decisions, events].every(Number.isSafeInteger)) return;
    if (checks < 1500 || decisions < 500 || events < decisions * 2 || observations !== 168) return;
    const expected = JSON.stringify({
      authorityProof: { pairs: ["ts-ts", "ts-go", "go-ts", "go-go"], checks, decisions, events, observations },
    });
    if (line === expected) return expected;
  } catch {
    // Never forward raw output from a failed private worker.
  }
}

function policyEvidence(output) {
  const line = output.endsWith("\n") ? output.slice(0, -1) : output;
  if (line.includes("\n") || line.includes("\r")) return;
  try {
    const { checks, events, decisions, policyWrites, completeBatches, incompleteBatches } =
      JSON.parse(line).policyProof;
    if (![checks, events, decisions, policyWrites, completeBatches, incompleteBatches].every(Number.isSafeInteger)) return;
    if (checks < 2000 || decisions < 2000 || events < decisions * 2 + policyWrites ||
        policyWrites < 200 || completeBatches < 16 || incompleteBatches < 8) return;
    const expected = JSON.stringify({
      policyProof: { pairs: ["ts-ts", "ts-go", "go-ts", "go-go"], checks, events, decisions,
        policyWrites, completeBatches, incompleteBatches },
    });
    if (line === expected) return expected;
  } catch {
    // Only the exact public aggregate above can leave the private worker.
  }
}

function policyContractEvidence(output) {
  const expected = JSON.stringify({ policyContractRecords: 62 });
  if (output === expected || output === expected + "\n") return expected;
}

function operationsEvidence(output) {
  const line = output.endsWith("\n") ? output.slice(0,-1) : output;
  if (line.includes("\n") || line.includes("\r")) return;
  try {
    const { checks, events, decisions, delivered, replayed, observations } = JSON.parse(line).operationsProof;
    if (![checks, events, decisions, delivered, replayed, observations].every(Number.isSafeInteger)) return;
    if (checks < 1200 || decisions < 1000 || events < 3000 || events < 2 * decisions || events !== delivered ||
        replayed < 200 || replayed > events || observations !== 40) return;
    const expected = JSON.stringify({ operationsProof: {
      pairs: ["ts-ts", "ts-go", "go-ts", "go-go"], checks, events, decisions, delivered, replayed, observations,
    }});
    if (line === expected) return expected;
  } catch {
    // Export only counts. Individual identifiers stay in the lab.
  }
}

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
const deadline = setTimeout(stop, 50 * 60_000);
try {
  for (const { label, script, diagnostic, evidence } of stages) {
    let code;
    let diagnostics = "";
    let output = "";
    const outputLimit = 4096;
    try {
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
      if (evidence) env.HEIMDALL_TEST_IDENTITY_MIGRATE = "/app/heimdall-migrate";
      active = spawn(process.execPath, [script, "--process"], {
        env,
        stdio: ["ignore", evidence ? "pipe" : "inherit", "pipe"],
      });
      active.stderr.setEncoding("utf8").on("data", (chunk) => {
        diagnostics += chunk.slice(0, 4096 - diagnostics.length);
      });
      active.stdout?.setEncoding("utf8").on("data", (chunk) => {
        output += chunk.slice(0, outputLimit - output.length);
      });
      [code] = await once(active, "close");
    } finally {
      active = undefined;
    }
    const proof = evidence && output.length < outputLimit && evidence(output);
    if (code !== 0 || interrupted || (evidence && !proof)) {
      const safe = diagnostic && diagnostics.split("\n").find((line) => diagnostic.test(line));
      console.error(safe ?? `The ${label} qualification did not complete successfully.`);
      process.exitCode = 1;
      break;
    }
    if (proof) console.log(proof);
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
