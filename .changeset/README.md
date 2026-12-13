# Changelog for the TypeScript and Go SDKs

Both SDKs ship together. Use `@techsavvyash/heimdall-sdk` for a change to either SDK, including Go-only changes. Start a language-specific note with **Go** or **TypeScript** so readers know who is affected.

## Add a note

From the repository root, run `pnpm changeset` and commit the generated Markdown file with your change. Choose `patch` for a fix, `minor` for a compatible feature or `major` for a breaking change. Describe the effect on the caller and any migration steps. Skip notes for internal tooling, tests and website-only edits.

You can also add a note without prompts.

```sh
pnpm changeset add --patch @techsavvyash/heimdall-sdk -m "Go now preserves cancellation when waiting for a workspace lookup."
pnpm changeset:status
```

The status command previews pending bumps without changing files. Changesets compares against `main` by default. If you only have a remote tracking branch, use `pnpm changeset status --since origin/main --verbose` to inspect your branch.

## Prepare a release

1. From a clean release branch, review the pending notes and run `pnpm changeset:version` once. This consumes the notes, updates the [SDK changelog](../sdk/typescript/CHANGELOG.md) and aligns the npm package, TypeScript and Go version constants, acceptance inventory and homepage. Use the repository script so the two SDKs stay in sync.
2. Review the diff. Update install instructions, migration guidance and the [release notes](../docs/content/guides/operations/releases.md) for the new version. A change in scope still needs a review of the acceptance scenarios.
3. Run `pnpm install --frozen-lockfile` and `pnpm run check`. Commit the reviewed release preparation and follow the [paired release rehearsal](../tests/release/README.md) before publication.

Version preparation creates no commit, tag or publication. Keep the existing qualification and approval process for npm, GitHub release artifacts and the `sdk/go/vX.Y.Z` tag.
