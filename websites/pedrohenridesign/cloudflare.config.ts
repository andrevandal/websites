import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// A dynamic EmDash site: logs and traces in production.
export default defineSiteConfig({
  name: "pedrohenridesign",
  observability: true,
  stagingHostname: "beta.pedrohenridesign.com.br",
})
