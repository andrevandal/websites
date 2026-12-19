import { defineConfig, envField, fontProviders } from "astro/config"
import sunUIAstroIntegration from "@vandal-websites/sun-ui/astro-integration"
import { robotsSitemap } from "@vandal-websites/robots-sitemap"
import cloudflare from "@astrojs/cloudflare"
import tailwindcss from "@tailwindcss/vite"

process.env.S3_PUBLIC_URL ||= "https://files.vandal.services/mjdtransporte"

const CANONICAL_SITE_URL = "https://mjdtransporte.log.br"

export default defineConfig({
  output: "server",
  adapter: cloudflare({
    sessionKVBindingName: "SESSION",
    imageService: "passthrough",
    prerenderEnvironment: "node",
  }),
  fonts: [
    {
      name: "Figtree",
      provider: fontProviders.google(),
      cssVariable: "--font-figtree",
      weights: ["400", "500", "600", "700", "800"],
      styles: ["normal"],
    },
  ],
  integrations: [
    sunUIAstroIntegration({
      svelte: true,
    }),
    robotsSitemap({ canonicalHost: CANONICAL_SITE_URL }),
  ],
  trailingSlash: "ignore",
  site: CANONICAL_SITE_URL,
  env: {
    schema: {
      S3_PUBLIC_URL: envField.string({
        context: "server",
        access: "public",
        default: process.env.S3_PUBLIC_URL,
      }),
    },
  },
  vite: {
    plugins: [tailwindcss()],
  },
})
