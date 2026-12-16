import { defineConfig } from "cf/config"

// The Worker settings every website shares. A site's cloudflare.config.ts names
// its Worker and overrides only what differs; the table in
// docs/guides/cloudflare-worker-settings.md lists each setting and its
// exceptions.

// The newest compatibility date the installed workerd supports. Raise it with
// the toolchain; a date the runtime does not know yet breaks local builds.
const COMPATIBILITY_DATE = "2026-12-08"

const OBSERVABILITY_OFF = {
  enabled: false,
  logs: { enabled: false },
  traces: { enabled: false },
  issues: { enabled: false },
}

const OBSERVABILITY_ON = {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: false,
  logs: {
    enabled: true,
    headSamplingRate: 1,
    invocationLogs: true,
    persist: true,
  },
  traces: { enabled: true, headSamplingRate: 1, persist: true },
  issues: { enabled: true },
}

type SiteSettings = {
  // The production Worker name, equal to the site's directory name. Staging is
  // `<name>-staging`.
  name: string
  // Logs, traces and issues in production: the dynamic EmDash sites only.
  // Previews never observe.
  observability?: boolean
  // Serve the Worker on workers.dev. Only a new site without a domain sets it;
  // remove it when the domain is bound.
  workersDev?: boolean
  // The host that serves this site's staging Worker, `beta.<production host>`.
  // Staging deploys put it behind Cloudflare Access. Omit it only while the
  // site has no domain (together with `workersDev`).
  stagingHostname?: string
}

const defineSiteConfig = ({
  name,
  observability = false,
  workersDev = false,
  stagingHostname,
}: SiteSettings) =>
  // `stagingHostname` rides on the function, not in the returned config, so
  // the config cf reads keeps only settings cf knows.
  Object.assign(
    defineConfig(ctx => ({
      worker: {
        name,
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: [
          "nodejs_compat",
          "nodejs_compat_populate_process_env",
        ],
        observability:
          observability && !ctx.isPreview
            ? OBSERVABILITY_ON
            : OBSERVABILITY_OFF,
        // Production and staging expose no preview URLs. A PR Preview gets its
        // address from cf, so its build leaves the preview URL setting alone.
        workersDev,
        ...(ctx.isPreview ? {} : { previewUrls: false }),
      },
    })),
    { stagingHostname }
  )

export { defineSiteConfig }
