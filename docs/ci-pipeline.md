# CI pipeline

## Checks and affected projects

Main CI runs on pushes and pull requests to `main`, and on manual dispatch. Its check job has read-only repository permissions. It installs the pinned toolchain/dependencies, validates release configuration, checks root scripts/config/docs, runs root tests and documentation checks, then executes affected Moon lint, format, typecheck, test and coverage tasks. Moon's dependency graph includes all eight websites, five packages and the image application; image deployment is routed separately from websites.

Local equivalents are `bun run check` and `moon run :build`. Standard builds and checks require no runtime secrets or optional registry skills. CI affected scoping is an optimization, not permission to omit local coverage of affected callers.

## Images build

`images:check`, `images:unit` and `images:build` are stages of `docker/images.Dockerfile`. All three start from the `deps` stage and use the release Cargo profile, so dependencies and their C code compile once per run; `unit` turns debug assertions and overflow checks back on for the images crate only. Fat LTO stays, so every source change still pays one optimizing link for the binary and one for the test binary.

A change to `docker/images.Dockerfile` alone also queues the image deployment.

When the images app or its Dockerfile changed, Main CI (and the container workflow's manual checks) first run `.github/actions/images-deps`: it creates a buildx builder, restores `deps` from the GitHub Actions cache (scope `images-deps`) and points the following `docker build` calls at that builder. The container publish job reads the same scope and writes nothing. A miss, an evicted entry (GitHub keeps at most 10 GB per repository) or a refused export only means a full compile. A pull request reads its own caches and those of `main`. Local builds use the default builder and need no setup.

## External-write boundary

Every deployment, image publication, preview creation/cleanup, release creation and release-comment job requires:

```text
github.event.repository.fork == false
```

This is conjoined with existing event, affected-project, success and same-repository PR conditions. Reusable image workflows enforce the guard themselves. Repository code does not grant deployment approval; GitHub environment protection rules and secrets remain the owner's gate.

Fork PR checks run read-only without Infisical, Cloudflare or remote-cache credentials and never receive previews or deployments. The `pull_request_target` title workflow only validates metadata and never checks out or executes PR code; its explicitly scoped metadata permissions do not authorize running a fork's application code.

## Optional remote cache

A trusted check job configures Moon's remote cache only when all required values are available: `MOON_REMOTE_HOST`, `MOON_REMOTE_HOST_USERNAME` and `MOON_REMOTE_HOST_PASSWORD`. The protocol follows the host scheme: `grpc(s)://` selects gRPC, anything else HTTP. Missing credentials leave local execution/cache working. The remote block is generated in the ephemeral checkout, never committed. Fork checks receive none of these credentials.

Remote cache credentials belong to CI tooling, not applications. Docker delivery uses the existing BuildKit secret interface; the image Dockerfile does not consume application secrets. Keep task inputs complete so cached outputs remain valid across branches.

## Website staging and production

An eligible main push builds each affected website once, validates its stage configuration, checks that the Build Output would upload (a credential-free `cf` dry run), records a digest and saves the Build Output for production. CMS core migrations, then the site's versioned CMS rollouts, run before the new version is uploaded. Staging deployment uses the staging environment and configuration. A change to the shared rollout code (the runner and its data and backup helpers, the deploy and seed-content scripts and the shared schemas) queues both CMS sites; a site migration queues its own site.

Only `brunabraz` and `pedrohenridesign` fetch runtime secret files from Infisical. Their seven database/S3/encryption core keys are mandatory; `S3_PUBLIC_URL` can derive from endpoint and bucket when absent. Explicitly empty supplied values still fail. Non-CMS targets skip Infisical and accept an empty secret file; their committed public asset defaults live only in Astro config. Public `IMAGES_BASE_URL` injection remains separate.

Production promotion waits for successful Main CI at the requested commit, downloads the saved staging artifact and verifies its digest. A CMS site first confirms, before anything else, that the checked-out commit is the promoted one, because its rollouts load from that checkout; it then applies the production core migrations from the artifact's manifest and the production rollouts before the upload. The job builds only the rollout storage client as tooling; it never rebuilds or mutates the promoted website artifact. Promotion uploads a production-configured version and routes production traffic to it. Rollouts are described in [the configuration guide](guides/provision-new-site-and-rotate-secrets.md#versioned-cms-rollouts). Infisical's production environment slug is `production`; stage-specific runtime values are not baked into the artifact.

The manual workflow deploys a website to staging by building the dispatched ref directly, without running Main CI checks; the two CMS sites accept only main there, because a branch's rollouts would become immutable staging history that later main deploys refuse. For production it promotes a Main CI staging artifact and requires that artifact's commit SHA. Image deployment uses the reusable container workflow instead.

A CMS site's staging deploys from main share one concurrency group per site across Main CI and the manual workflow, and production promotions of any site share one per site across the manual workflow and releases. No group cancels a running deploy. Every other staging deploy (sites that write no data, and manual dispatches from other refs, which CMS sites refuse) keeps a group per run, so it neither replaces nor is replaced by another; pull request previews stay scoped to their PR. GitHub keeps one running and one pending job per group and replaces an older pending job with a newer one, so for a CMS site not every pushed commit is staged and deploys need not finish in push order. A replaced deploy job ends cancelled, which marks that commit's Main CI run cancelled (its other jobs are not cancelled) and blocks promoting any site of that commit. Recover by re-running that Main CI run, then promoting the same commit. This works only while staging has recorded no newer rollout for that site; otherwise the re-run fails closed at the rollout step and the change ships in a new reviewed release, never by promoting a different commit. The re-run also leaves the older commit on staging, so once the promotion is done, dispatch the manual workflow from main to put current main back there; like any deploy, it fails closed at the rollout step if the recorded history is not compatible with main. The stage database's rollout lock, not the group, is what stops two rollouts from running at once, including a local run beside CI.

Once a stage has recorded a rollout, the pipeline refuses to deploy or promote a commit that lacks it, such as an earlier commit of that site, so promoting an older commit is not a general rollback. An owner rolls the running code back by reactivating a previous Worker Version in Cloudflare, after confirming that it works with the current core EmDash schema: rollouts only add, but that does not establish core compatibility. The database is never rolled back automatically. See [the configuration guide](guides/provision-new-site-and-rotate-secrets.md#older-commits-and-rollback).

## Cloudflare CLI uploads

Deployments run the `cf` CLI from the repository's locked install (a caret range in the root manifest), never from a fresh download. Dependabot proposes its minor and patch releases in their own pull request, to be rehearsed on staging before it merges; a major release needs a manual analysis first. A build writes the website's Build Output; the deploy script copies it, names the Worker, adds the Stage's vars, secrets and KV namespace to the copy, then runs `cf workers versions create --prebuilt` there. A Worker that does not exist yet is created by `cf deploy --prebuilt` first. `cf workers deployments create` then routes all traffic to the uploaded Version. PR previews use `cf previews deploy` on a build made with `CLOUDFLARE_PREVIEW_BUILD=true`; `cf` refuses to mix Preview and standard builds in either direction.

`cf workers versions create` never overrides remote state. When the Worker was last deployed from the API or the dashboard, or its settings differ from the build's, it aborts with "Aborting the upload operation because of conflicts" and the job fails. Reconcile the difference in the dashboard. Deploying once from an operator machine with `cf deploy --prebuilt --force` also clears it, but that call re-applies the Worker's triggers and settings, so check workers.dev and observability first. Every Worker setting that all sites share, its standard and its exceptions are in [the Worker settings guide](guides/cloudflare-worker-settings.md).

## Selected EmDash preview deployment

Only same-repository PRs can create previews. `brunabraz` and `pedrohenridesign` build the preview flavor with native Access integration and PR-specific D1, R2 and session resources. They read no standard-stage Infisical secrets. Redeploys preserve the same preview's data; PR cleanup deletes only that preview and its resources, including media before removing its R2 bucket. Other websites use their standard non-CMS content and public asset defaults.

Preview Access policies and applications are operator-owned. GitHub supplies the team-domain build input; Cloudflare Preview Base, on each `<site>-staging` Worker (previews are created with `--worker-name <site>-staging`), owns the per-site audience and the staging `S3_ENDPOINT` and `S3_BUCKET` that prefix code-owned assets. Never copy production Turso/S3 credentials into Preview Base. Preview CMS media stays on the Worker media route rather than the production public bucket. See [Access setup and verification](guides/cloudflare-access-for-previews.md).

Lighthouse runs against the deployed preview. Every preview is behind Cloudflare Access, so every audit goes through a local service-token proxy and credentials are absent from browser settings, third-party requests and reports. Missing service-token secrets skip that audit with a warning, not a green audit result, because Lighthouse would otherwise report the Access login page. The workflow checks audit results for leaked secrets before uploading. Release PRs link existing staging URLs rather than building redundant previews; the account subdomain comes from `CLOUDFLARE_WORKERS_SUBDOMAIN`.

## Image publishing and releases

The container workflow checks the image app on manual dispatch, scaffolds its Moon Docker workspace, builds and publishes the `images-app` image, and triggers the configured deployment integration for the chosen environment. Publish/deploy jobs are guarded in the reusable workflow, not only its callers. No private service endpoint is committed in these docs.

Release-please maintains component versions, changelogs and tags. The root uses unprefixed version tags; website components match their keys and the image component is `images-app`. The grouping script keeps a merged PR's main changelog entry and nests its branch entries beneath it, preserving descriptions instead of listing them twice at the same level. Released websites promote their staging artifacts; an image release dispatches the container workflow.

## Edge protection (WAF and Bot Fight Mode)

`scripts/edge-waf.ts` keeps each site zone's WAF custom rules (phase `http_request_firewall_custom`) and Bot Fight Mode in the state its rule data defines (`scripts/edge-waf-rules.ts`; zone names only, zone ids are looked up at run time). Rules whose ref starts with `waf-` are managed; any other rule on the zone is preserved in place. Free-plan limits (5 custom rules, 4096-character expressions, no regex operator) are asserted offline.

```sh
bun run waf --validate        # offline, no token: generate and check limits
bun run waf                   # dry-run (default): print the diff, write nothing
bun run waf --check           # dry-run that exits 1 on drift
bun run waf --site brunabraz --apply
```

`--apply` replaces the entrypoint with managed plus preserved rules, sets `fight_mode`, re-reads and fails if the zone still differs. Exit codes: 0 no drift (or a dry-run), 1 drift under `--check`, 2 error. The token is `CLOUDFLARE_API_TOKEN`, a custom API token whose permissions are all in the **Zone** category and whose Zone Resources include only the target zones: **Zone > Zone > Read** (resolves the zone by name), **Zone > Zone WAF > Edit** (the `http_request_firewall_custom` entrypoint) and **Zone > Bot Management > Edit** (`fight_mode`). Do not use **Account > Account WAF**: it covers account-level rulesets, not zone custom rules. The API names these `Zone Read`, `Zone WAF Write` and `Bot Management Write`, per the [token permissions reference](https://developers.cloudflare.com/fundamentals/api/reference/permissions/). Main CI runs the generator's tests with the root scripts tests and does not touch production zones. Cloudflare has no server-side expression validation, so a dry-run against the real zone is the only remote check. A manual `workflow_dispatch` job for `--check` or `--apply` can be added later behind the environment protection rules and the non-fork guard.

## Evidence and operation

Local checks prove code behavior under their exercised providers. They do not prove live OIDC subjects, Access policy coverage, production CMS storage, rollouts or backups against live data, remote permissions or deployed customer domains. Record actual invocations and browser results rather than inferring those integrations from a successful build. Runtime ownership and local-provider details are in [the configuration guide](guides/provision-new-site-and-rotate-secrets.md) and [local EmDash development](guides/emdash-local-development.md).
