# Heimdall website

Vite builds the React [homepage](https://heimdall-rust.vercel.app/) from `packages/homepage/`. Quartz publishes **only** [`content/guides/`](content/guides/) at [Documentation](https://heimdall-rust.vercel.app/documentation). Start at [Get started](content/guides/documentation.md).

## Where to write

- **Integrating an SDK** belongs under `content/guides/`. Pick the task that a reader is trying to complete. Put setup and language examples in `sdk/`, sign-in and enrollment in `identity/`, and permissions and workspaces in `access/`. The remaining sections cover `resources/`, `agents/` and `operations/`.
- **Working on Heimdall** belongs outside that folder. Keep [design decisions](content/design/), [review contracts](content/review/), [test evidence](content/evidence/) and [implementation plans](content/implementation-phases.md) in the repository. They stay out of the published HTML, search results, feed and sitemap.

Use short, stable filenames. Link new guides from their section’s `index.md` and add their slug to the reading order in `quartz.config.yaml`. For a moved guide, add its previous slug to [`redirects.json`](redirects.json). The empty key is the default destination. Add an entry for each heading that moved to another page or changed its anchor. Unchanged fragment identifiers carry over automatically.

## Local development

Use Node 24 and the pnpm version pinned at the repository root. From that directory, run

```sh
nvm use
pnpm install --frozen-lockfile
pnpm run docs:dev
```

Open http://localhost:8080/documentation. Start `pnpm run homepage:dev` in a second terminal. Vite serves the homepage and links to Quartz on port 8080. Set `VITE_HERO=portrait` to preview the alternate artwork. The default is `portal`.

## Check a website change

Run these commands from the repository root to test the production build locally.

```sh
pnpm exec playwright install --only-shell chromium
pnpm run check:site
pnpm run test:site
```

The first command installs the browser. Repeat it when Playwright changes. The site check validates formatting, imports, acceptance records, homepage tests, Mermaid diagrams and guide links, then builds the combined site. The browser check starts a temporary preview of that build and tests navigation, search, the graph and install controls on desktop and mobile.

CI uses this path for changes confined to the website, its browser checks and the root README. An edit to the Effect guide also runs its examples against the packaged SDK. Mixed changes, missing comparison commits and manual runs get the full suite. The local pre-push hook still runs `pnpm run check`.

## Verify a release

With Quartz running, use `pnpm exec playwright install --only-shell chromium` once, then run `node scripts/check-docs-navigation.mjs` from the repository root. This opens fresh desktop and mobile sessions to verify the article title, section links and favicon on top-level and nested pages. Pass the deployed site URL as the first argument to repeat the check after promotion.

The homepage and repository README use `packages/homepage/src/helm.svg`. Quartz serves the same SVG from `docs/quartz/static/helm.svg`. Its favicon and social preview plugins also need a PNG copy at `docs/quartz/static/icon.png`.

Run `node scripts/check-homepage-install.mjs` against the Vite homepage. Pass the Vite URL if it uses a port other than 5173. The check verifies the npm and tarball links and compares the displayed and copied commands for both SDKs on desktop and mobile. Repeat it with the public URL after promotion.

Run `pnpm run check` from the repository root. The docs build checks Mermaid syntax in the source and generated HTML. It verifies that every guide can be reached from Get started, checks internal links and redirects, and compares the build and search index to the public source tree. Verify the paths to the release files, setup guide and documentation. Confirm that following the title link back to the homepage reloads its install controls. Keep the version in `packages/homepage/src/main.jsx` and the upgrade guide aligned with the public SDKs.

## Publish with the Vercel CLI

The production project is `heimdall` in the `techsavvyashs-projects` scope. The root `vercel.json` supports a full source build. To publish the exact output already verified locally, use the tested static files from `docs/public/`. Stage them in a new directory to keep the application source, environment files and build caches out of the upload. From the repository root after a successful build, run

```sh
stage=$(mktemp -d)
cp -R docs/public "$stage/public"
printf '%s\n' '{"framework":null,"installCommand":"","buildCommand":"","outputDirectory":"public","cleanUrls":true}' > "$stage/vercel.json"
cd "$stage"
vercel link --project heimdall --scope techsavvyashs-projects --yes
vercel deploy --prod --skip-domain --scope techsavvyashs-projects --dry
```

Check that the file list contains only `public/` and `vercel.json`. Stage the production build with `vercel deploy --prod --skip-domain --scope techsavvyashs-projects`. Use its deployment URL as `deployment` to verify the site before promoting it.

```sh
vercel curl / --deployment "$deployment" --scope techsavvyashs-projects
vercel curl /documentation --deployment "$deployment" --scope techsavvyashs-projects
vercel curl /sdk/typescript --deployment "$deployment" --scope techsavvyashs-projects
vercel promote "$deployment" --scope techsavvyashs-projects
```

Verify both public URLs after promotion. When changing the production domain, update `configuration.baseUrl` in `quartz.config.yaml` before rebuilding. Keep the temporary staging directory private and discard it after deployment.

## Other hosting

The container build uses the repository root as its context. Run `docker build -f docs/Dockerfile .` to build the Caddy image. The Railway docs service can still use `RAILWAY_DOCKERFILE_PATH=docs/Dockerfile` and its assigned `PORT`. Deploying the website does not update the SDKs or any product runtime.

## Upstream

Quartz 5 was vendored at commit `97a2d05f80c4c50534959b1d0d41cc4b3895625e`. The MIT license is in `LICENSE.txt`.
