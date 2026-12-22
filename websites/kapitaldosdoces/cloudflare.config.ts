import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// A dynamic EmDash site: logs and traces in production. No domain yet, so the
// Worker is served on workers.dev and staging has no hostname; set
// `stagingHostname` and drop `workersDev` when the domain is bound.
export default defineSiteConfig({
  name: "kapitaldosdoces",
  observability: true,
  workersDev: true,
})
