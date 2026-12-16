# Cloudflare Worker settings

Every website's Worker takes its settings from one module, `scripts/cloudflare-defaults.ts`. A site's `cloudflare.config.ts` calls `defineSiteConfig` with the Worker name and overrides only what differs, so a change to a shared value reaches all seven sites at once.

Worker names are the website key: production `<site>`, staging `<site>-staging`, and PR previews `pr-<N>` on the staging Worker. The repository names are authoritative. When an account Worker carries another name, fix the account, not the repository.

| Setting             | Standard                                                                                                                                                                 | Exceptions                                                                          |
| :------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| Compatibility date  | The newest date the installed workerd supports: 2026-12-08, the oldest of the installed copies. Raise it with the toolchain; never set a date the runtime does not know. | none                                                                                |
| Compatibility flags | `nodejs_compat` and `nodejs_compat_populate_process_env`, so secrets and text bindings are readable on `process.env`.                                                    | none                                                                                |
| workers.dev         | Production off, because the site is served from its custom domain. Staging on: the deploy script turns it on in the upload copy, since staging has no domain.            | `transportugal` and `clinicamauricioaraujo` stay on until they have a custom domain |
| Preview URLs        | Not set; they follow workers.dev.                                                                                                                                        | none                                                                                |
| PR previews         | Built with `CLOUDFLARE_PREVIEW_BUILD=true` and created on the staging Worker, with a KV namespace per PR (`<site>-pr-<N>`). Observability off.                           | The CMS sites also get a D1 database and an R2 bucket per PR                        |
| Observability       | Production off. Logs, traces and issues on at sampling rate 1 for the dynamic EmDash sites. Previews always off.                                                         | `brunabraz` and `pedrohenridesign` are on                                           |
| KV `SESSION`        | Declared by the adapter without an id. The deploy script adds the namespace per Stage: `<site>-staging`, `<site>`, `<site>-pr-<N>`.                                      | none                                                                                |
| Assets              | The `ASSETS` binding and the static files are part of the Build Output; nothing to configure.                                                                            | none                                                                                |

## Changing a setting

Change a shared value in the module and a site's value in its own config, then let the pipeline deploy. A new site starts with `workersDev: true`, because it has no custom domain yet; remove the override once one is bound.

As of cf 1.1.0, `cf workers versions create` uploads code, bindings, variables and secrets and leaves workers.dev and observability alone (read from the cf source, not observed against Cloudflare). Those two take effect when `cf deploy` runs: when the pipeline creates a Worker that does not exist yet, or when an operator runs `cf deploy --prebuilt --force`. See [the CI pipeline](../ci-pipeline.md#cloudflare-cli-uploads) for the strict upload check.

Do not change these settings in the dashboard. That marks the Worker as last deployed from the dashboard, and the next upload aborts on the conflict until the config and the dashboard agree.
