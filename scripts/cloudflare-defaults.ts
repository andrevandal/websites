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
  // Also serve production on workers.dev. Set it while a site has no custom
  // domain.
  workersDev?: boolean
}

const defineSiteConfig = ({
  name,
  observability = false,
  workersDev = false,
}: SiteSettings) =>
  defineConfig(ctx => ({
    worker: {
      name,
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: [
        "nodejs_compat",
        "nodejs_compat_populate_process_env",
      ],
      observability:
        observability && !ctx.isPreview ? OBSERVABILITY_ON : OBSERVABILITY_OFF,
      workersDev,
    },
  }))

export { defineSiteConfig }
