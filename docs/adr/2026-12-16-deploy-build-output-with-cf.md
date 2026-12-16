# Deploy the Build Output with the cf CLI

## Context

Version 15 of Astro's Cloudflare adapter stops writing a Wrangler config and a dist folder. It writes a Build Output that Cloudflare's `cf` CLI uploads as is, and it refuses to build while a Wrangler config exists. The pipeline must keep three guarantees: build once and promote the same bytes from staging to production, verified by digest; give every Stage its own configuration at upload time; and keep PR previews isolated with their own bindings.

## Decision

Each site declares its Worker in a TypeScript Cloudflare config. The settings all sites share live in one module; a site overrides only what differs: its Worker name and whether production logs and traces are on (the dynamic CMS sites only). Previews never observe. No Worker is served on workers.dev, except a new site until it has a domain (`workersDev: true`), and production and staging expose no preview URLs. Staging is reached on `beta.<site>.com.br` behind Cloudflare Access; PR previews have their own addresses.

The build artifact is the Build Output, digested as before. At upload the deploy script copies it, names the Worker for the Stage, adds the Stage's variables and session KV namespace and passes secrets in a separate file, so the artifact never changes between Stages. One `cf` command uploads a Version and another routes all traffic to it; a Worker that does not exist yet is created by a first `cf deploy`.

Previews are built with a dedicated flag, because `cf` rejects a standard Build Output for a Preview and the reverse. Their copy adds PR-owned KV, D1 and R2 bindings.

`cf` is a root dependency with a caret range, locked by the lockfile and run from the repository's install, never fetched at run time. Dependabot proposes minor and patch releases in their own pull request, rehearsed on staging; a major release needs a manual analysis. The script checks the Version ID and Worker name in `cf`'s result file, and refuses a Build Output without a session KV binding, which `cf` would otherwise create on its own. CI also runs a credential-free upload dry run on every staging build.

The compatibility date is the newest one the installed workerd supports. Wrangler stays at the root only for Preview Base secrets, which `cf` has no command for.

## Alternatives rejected

- **Stay on adapter 14 and Wrangler.** It works, but defers the same migration.
- **`cf deploy` for every release.** Each run re-applies triggers and settings, and it does not separate uploading from routing traffic.
- **Generate each Stage's config at build time.** Staging and production would be built separately, losing the guarantee that production runs the staging bytes.
- **Pin `cf` exactly and bump it by hand.** A deploy tool would drift until an incident; a Dependabot pull request with a staging rehearsal gives the same control.

## Consequences

- An upload aborts when the Worker was last deployed from the API or the dashboard, or when its remote settings differ from the build's. The first staging deploy of each site is a rehearsal; the second proves the strict check passes.
- Artifacts saved before this change cannot be promoted by code from after it, and the reverse. The artifact name changed so that a mismatch fails at download.
- In cf 1.1.0 uploading a Version leaves workers.dev and observability alone; creating a Worker, or an operator's forced `cf deploy`, applies them. Changing them in the dashboard makes the next upload abort until config and dashboard agree.
