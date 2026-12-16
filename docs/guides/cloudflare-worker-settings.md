# Cloudflare Worker settings

Every website's Worker takes its settings from one module, `scripts/cloudflare-defaults.ts`. A site's `cloudflare.config.ts` calls `defineSiteConfig` with the Worker name and overrides only what differs, so a change to a shared value reaches all seven sites at once.

Worker names are the website key: production `<site>`, staging `<site>-staging`, and PR previews `pr-<N>` on the staging Worker. The repository names are authoritative.

| Setting             | Standard                                                                                                                                                                 | Exceptions                                            |
| :------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------- |
| Compatibility date  | The newest date the installed workerd supports: 2026-12-08, the oldest of the installed copies. Raise it with the toolchain; never set a date the runtime does not know. | none                                                  |
| Compatibility flags | `nodejs_compat` and `nodejs_compat_populate_process_env`, so secrets and text bindings are readable on `process.env`.                                                    | none                                                  |
| Staging hostname    | `stagingHostname: "beta.<site>.com.br"`, read by the staging deploy to put the host behind Access.                                                                       | a new site without a domain omits it                  |
| workers.dev         | Off by default. A PR Preview has a workers.dev address, issued by `cf previews`.                                                                                         | a new site, until it has a domain (see below)         |
| Preview URLs        | Off in production and staging. A Preview build leaves the setting alone, so `cf previews` keeps issuing its URLs.                                                        | none                                                  |
| PR previews         | Built with `CLOUDFLARE_PREVIEW_BUILD=true` and created on the staging Worker, with a KV namespace per PR (`<site>-pr-<N>`). Observability off.                           | The CMS sites also get a D1 database and an R2 bucket |
| Observability       | Production off. Logs, traces and issues on at sampling rate 1 for the dynamic EmDash sites. Previews always off.                                                         | `brunabraz` and `pedrohenridesign` are on             |
| KV `SESSION`        | Declared by the adapter without an id. The deploy script adds the namespace per Stage: `<site>-staging`, `<site>`, `<site>-pr-<N>`.                                      | none                                                  |
| Assets              | The `ASSETS` binding and the static files are part of the Build Output; nothing to configure.                                                                            | none                                                  |

## Reaching a Worker

Production is reached through its custom domain, which is bound in the dashboard, not in the config. Staging is reached through the `stagingHostname` the site declares (`beta.<site>.com.br`), protected by Cloudflare Access (application `Protect staging websites`); production is public. A PR Preview is the other way to see a change.

`scripts/new-website.ts` generates `workersDev: true` for a new site, so it has a workers.dev address until its domains are bound. Remove the option when the domain is bound. The Build Output is shared by staging and production and an upload copies its settings, so the staging Worker of a new site is also on workers.dev, outside Access, until the option is removed.

## Changing a setting

Change a shared value in the module and a site's value in its own config, then let the pipeline deploy.

As of cf 1.1.0, `cf workers versions create` uploads code, bindings, variables and secrets and leaves workers.dev, preview URLs and observability alone (read from the cf source, not observed against Cloudflare). Those settings take effect when `cf deploy` runs: when the pipeline creates a Worker that does not exist yet, or when an operator runs `cf deploy --prebuilt --force`. They can also be aligned on an existing Worker through the Cloudflare API. See [the CI pipeline](../ci-pipeline.md#cloudflare-cli-uploads) for the strict upload check.

Do not change these settings in the dashboard. That marks the Worker as last deployed from the dashboard, and the next upload aborts on the conflict until the config and the dashboard agree.
