# Paired release rehearsal

[Issue 91](https://github.com/techsavvyash/heimdall/issues/91) tracks one release of both SDKs. See the [inventory](../acceptance/README.md), [migration guide](../../docs/content/guides/operations/upgrade.md) and [changelog](../../docs/content/guides/operations/releases.md).

For a new release, review `pnpm changeset:status` and run `pnpm changeset:version` on a clean release branch. Review and commit the [paired changelog and version updates](../../.changeset/README.md#prepare-a-release) before building a candidate. When repeating a rehearsal, use the original commit.

## Run a rehearsal locally

Use a clean checkout, Node 24, pnpm 12.10.1, Go 1.26.11, Docker with Compose, Helm and Python 3. Install the GitHub CLI to retrieve the previous public artifact. Use a fresh directory outside this repository. The preparation step records the Git commit, model and schema revisions, service pins, selected profiles and archive digests before any results are collected.

```sh
pnpm install --frozen-lockfile
pnpm run check:acceptance
work=$(mktemp -d)
git fetch --no-tags --depth=1 origin refs/tags/sdk/go/v0.5.0:refs/tags/sdk/go/v0.5.0
gh release download sdk/go/v0.5.0 -p 'techsavvyash-heimdall-sdk-0.5.0.tgz' --output "$work/v05.tgz"
node tests/release/candidate.mjs prepare "$work/input" "local-$(date +%s)"
node tests/release/candidate.mjs verify "$work/input"
python3 tests/release/archive.py --compare "$work"/input/*.tgz "$work"/input/*.zip "$work"/input/*.tar.gz
HEIMDALL_UPGRADE_EVIDENCE="$work/upgrade.json" node tests/release/consumer.mjs "$work/input" "$work/v05.tgz"
HEIMDALL_GO_ARCHIVE=$(echo "$work"/input/*.zip) HEIMDALL_OFFLINE_EVIDENCE="$work/offline.json" HEIMDALL_PARITY_EVIDENCE="$work/parity.json" node tests/identity/helpers-offline.mjs --compare "$work"/input/*.tgz
node tests/identity/performance.mjs > "$work/performance.json"
```

The isolated registry fetches the pinned production dependencies and the SDK's development pin for the Effect peer, then verifies their lockfile integrity. npm receives a fresh home and a loopback registry. The Go consumer resolves the exact candidate ZIP at its proposed version in an empty module cache. The upgrade rehearsal verifies the previous release checksum and Git tag, runs its actual readers, drains their database login, activates the new protocols and verifies both reader generations. Restoration uses a fresh database with the committed cutoff and current audit records. ZITADEL and OpenFGA remain unchanged throughout the restore.

Run `pnpm run check:package "$work"/input/*.tgz` to test the TypeScript archive separately. The check installs three independent projects. One uses the Promise API without declaring Effect. The others supply the SDK's build version and a different host version from the supported peer range, subject to the 30-day release age. Both hosts compile the [#99 reproducer](https://github.com/techsavvyash/heimdall/issues/99) and the Effect guide, verify a shared runtime and run an audited operation.

The performance run uses a fixed dataset and concurrency one. Its cold samples include the first request in each initialized process. Warm samples use an existing process after warmup. Interpret the numbers as measurements of that runner, including worker communication. The 40 independent checks authenticate on each request. A 40-item snapshot authenticates once and splits work at the configured limit of seven. Compare latency per iteration and throughput per authenticated request or returned item. The counts cover OpenFGA requests and committed audit and delivery records. They exclude issuer HTTP totals and general database query counts.

## Qualify a single revision

Trigger **Paired release qualification** manually on the desired revision once the workflow is on the default branch. A push to `codex/heimdall-v06` whose head commit includes `[qualification]` also runs it. The workflow has read-only repository permissions. It cannot publish a release.

1. The prepare job builds the package, Go module and operator bundle once. The operator bundle targets the Linux runner. Each suite downloads these files, verifies them against the checkout and compares the compiled SDK files before and after execution.
2. Fresh jobs exercise identity and session boundaries, Chromium callbacks, isolated enterprise directories, agents, policy, operations, installed helpers, migration, Compose and Helm. A separate job records request costs. The ten scenario jobs each own a disjoint part of the plan.
3. Collection rejects unexpected operations, raw identifiers, missing evidence, stale service versions and mismatched digests. A failed job cannot submit a partial result. Qualification rechecks the full plan and preserves the exact inputs, redacted results and performance report in `qualified-COMMIT-ATTEMPT`.
4. If any job failed, retain that attempt and identify the cause. Start a fresh run or rerun **all** jobs. Reusing results from a prior attempt fails. Record the Actions links and the independent Railway runtime and reference-application proofs in Quartz. Check both the branch and pull request workflow results.

An operator can verify a downloaded qualified directory with the exact clean checkout.

```sh
node tests/release/candidate.mjs verify "$input"
node tests/acceptance/check.mjs qualify "$input/candidate.json" "$input/results.json"
(cd "$input" && shasum -a 256 -c SHA256SUMS)
```

## Publication boundary

Approval must identify the qualified Git revision and digests. Verify ownership of the scoped npm package and the authorized publication method separately. Publish only the reviewed bytes. The Go module uses the nested tag `sdk/go/vX.Y.Z` at the tested commit. Its tag job retrieves the successful qualification for that commit and checks the files again. A later commit recording evidence has a different SHA and would require a new qualification if selected for release.

Retain the candidate directory securely beyond the Actions artifact lifetime. Record the public npm, GitHub release and Go module installation proof separately after publication. The local npm mirror and file proxy demonstrate prepublication installation only.

After publication, run the following read-only verifier from the approved checkout. It checks the GitHub tag commit and all four release files, the downloaded and installed npm archive, and a clean external consumer of the public Go module. The Go proxy can encode a ZIP differently. Compare the canonical module and manifest sums with the candidate.

```sh
node tests/release/public.mjs "$input"
```

For a release distributed through GitHub and Go only, use the following command. It installs the TypeScript tarball from the verified GitHub release URL in a fresh project, checks the lockfile URL and integrity, and runs the same public Go checks. Its report uses `githubTarball` and makes no claim about npm registry publication.

```sh
node tests/release/public.mjs "$input" --github-only
```

## Repeat the tag check after a resource probe correction

A failed tag run stays in the release history. Keep the module tag and all qualified bytes immutable. If only the OpenFGA resource probe needed correction, use **Paired SDK build** on a reviewed revision with the corrected probe. Supply the full tag and commit from the qualified manifest.

```sh
gh workflow run release-candidate.yml --ref main \
  -f release_tag=sdk/go/v0.6.0 \
  -f qualified_commit=4221f8aa502ac80dd53bfaaf80d75afdd6d2888a
```

The workflow checks the tag target, rejects differences outside the probe, its CI configuration and documentation, and runs the suite from the tagged checkout. The updated resource probe runs only for the OpenFGA step. The workflow restores the original test, verifies the clean checkout, and retrieves the artifacts qualified for the original commit. Record both runs in the release report. Changes to the runtime, fixtures or any other gate require a new qualification.
