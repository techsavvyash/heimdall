import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evidence } from "../acceptance/evidence.mjs";
import { matrix } from "../identity/lab.mjs";
import { runOAuth } from "../identity/oauth.mjs";
import { verify } from "./candidate.mjs";
import { installCurrent, installPrevious, previous } from "./install.mjs";
import { upgrade } from "./upgrade.mjs";

const [dir, baseline, ...extra] = process.argv.slice(2);
assert(dir && baseline && !extra.length, "Usage: consumer.mjs CANDIDATE_DIRECTORY V05_TARBALL");
const root = mkdtempSync(join(tmpdir(), "heimdall-consumer-"));
let stage = "candidate verification";
let lane;
try {
  const { candidate, files } = verify(resolve(dir));
  const records = evidence();
  stage = "Promise and Effect consumer";
  execFileSync("pnpm", ["run", "check:package", files.ts], { stdio: "inherit", timeout: 300000 });
  stage = "previous consumer";
  const legacy = installPrevious(join(root, "previous"), resolve(baseline));
  stage = "candidate consumers";
  const current = await installCurrent(join(root, "current"), files);
  stage = "installed OAuth clients";
  await runOAuth(current);
  for (const pair of matrix) {
    lane = pair.join("-");
    await upgrade(pair, { legacy, current }, records, (name) => {
      stage = name;
    });
    console.log("Upgrade and restore passed", lane);
  }
  stage = "consumer evidence";
  assert.deepEqual(verify(resolve(dir)).candidate, candidate);
  const observations = records.finish(process.env.HEIMDALL_UPGRADE_EVIDENCE, 18);
  console.log(
    JSON.stringify({
      previous: previous.commit,
      candidate: candidate.commit,
      npm: current.npm,
      goSum: current.goSum,
      observations,
    }),
  );
} catch (error) {
  // Child processes may have a disposable database URL in the invocation.
  // Only emit the stage, an error category and source line numbers.
  const locations = [...(error.stack ?? "").matchAll(/\/tests\/([\w/-]+\.mjs:\d+:\d+)/g)]
    .slice(0, 5)
    .map((match) => match[1]);
  console.error("Consumer failed", lane, stage, error.name, error.code, error.status, locations);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
