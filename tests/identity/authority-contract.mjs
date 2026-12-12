import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidence } from "../acceptance/evidence.mjs";

function observeFixtures(tsFilter, goFilter, consume) {
  const directory = mkdtempSync(join(tmpdir(), "heimdall-authority-contract-"));
  try {
    for (const [sdk, command, args, cwd] of [
      [
        "ts",
        "pnpm",
        ["exec", "vitest", "run", "test/v06-delegation.test.ts", "-t", tsFilter],
        new URL("../../sdk/typescript/", import.meta.url),
      ],
      [
        "go",
        "go",
        ["test", "-mod=readonly", "-count=1", "-run", goFilter, "./internal/delegation"],
        new URL("../../sdk/go/", import.meta.url),
      ],
    ]) {
      const path = join(directory, sdk + ".jsonl");
      execFileSync(command, args, {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GOTOOLCHAIN: process.env.GOTOOLCHAIN,
          GOMAXPROCS: process.env.GOMAXPROCS,
          HEIMDALL_AUTHORITY_FIXTURE_REPORT: path,
        },
        encoding: "utf8",
        timeout: 180000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const observations = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
      consume(sdk, observations);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function exerciseDeadlineContract() {
  observeFixtures(
    "^depth-one-and-deadline$",
    "^TestDelegationFixtures$/^depth-one-and-deadline$",
    (sdk, observations) => {
      const exact = observations.filter((entry) => entry.boundary === "at-deadline");
      assert.equal(exact.length, 1, "Missing exact deadline observation for " + sdk);
      assert(Number.isSafeInteger(exact[0].pid) && exact[0].pid > 0);
      assert.equal(exact[0].now, 3000);
    },
  );
}

if (import.meta.main) {
  const results = evidence();
  observeFixtures(
    "^(human-to-human|human-to-agent|agent-to-human|agent-to-agent|depth-one-and-deadline|starts with delegation disabled)$",
    "^(TestDelegationFixtures|TestExplicitDelegationLimits)$",
    (sdk, observations) => {
      assert.equal(observations.length, 14);
      for (const entry of observations) {
        if (entry.boundary === "at-deadline") continue;
        results.observer(
          entry,
          entry.scenario,
          [sdk],
          "contract",
          entry.profile,
        )(entry.name, {
          ...entry,
          processes: [entry.pid],
        });
      }
    },
  );
  const observations = results.finish(process.env.HEIMDALL_AUTHORITY_CONTRACT_EVIDENCE, 26);
  console.log(JSON.stringify({ authorityContractProof: { observations } }));
}
