import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// No custom domain yet: keep the workers.dev address until one is bound.
export default defineSiteConfig({
  name: "clinicamauricioaraujo",
  workersDev: true,
})
