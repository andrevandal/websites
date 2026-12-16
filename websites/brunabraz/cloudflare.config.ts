import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// A dynamic EmDash site: logs and traces in production.
export default defineSiteConfig({
  name: "brunabraz",
  observability: true,
  stagingHostname: "beta.brunabraz.com.br",
})
