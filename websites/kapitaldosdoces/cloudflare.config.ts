import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// A dynamic EmDash site: logs and traces in production. The staging host
// follows the provisional canonical domain in astro.config.js; change both
// when the customer domain is defined.
export default defineSiteConfig({
  name: "kapitaldosdoces",
  observability: true,
  stagingHostname: "beta.kapitaldosdoces.com.br",
})
