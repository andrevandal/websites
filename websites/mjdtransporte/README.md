# MJD Transporte Website

Astro SSR website deployed to Cloudflare Workers.

## Stack

- Astro SSR on Cloudflare Workers + Assets
- Tailwind CSS v4 via `@tailwindcss/vite`
- `@vandal-websites/sun-ui` for shared layout, image, icon, and button primitives
- `astro-iconset` with local SVG icons in `src/icons/`
- Svelte 5 integration for isolated interactions that require hydration

## Structure

```text
websites/mjdtransporte/
├── public/favicon.svg
├── src/
│   ├── components/
│   ├── icons/
│   ├── layouts/Layout.astro
│   ├── pages/index.astro
│   └── styles/global.css
├── astro.config.js
├── cloudflare.config.ts
├── moon.yml
└── tsconfig.json
```

## Local development

Run from repository root:

```sh
moon run mjdtransporte:dev
moon run mjdtransporte:check
moon run mjdtransporte:typecheck
moon run mjdtransporte:build
```

## Configuration

The site ID is the folder name and the canonical host is `CANONICAL_SITE_URL`
in `astro.config.js`. That config also declares the public server variable
`S3_PUBLIC_URL` with the site's bucket default, preserving nonempty build-time
overrides. This non-CMS site needs no Infisical export or mandatory runtime secret.
Deploys attach Worker variables at request time through `getSecret`, so one build
serves every Stage:

| Variable          | Source                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `S3_PUBLIC_URL`   | Typed public default from `astro.config.js`; runtime S3 variables can override the asset base. |
| `IMAGES_BASE_URL` | CI-injected public Worker variable.                                                            |

Google Analytics IDs, if any, are committed in the layout.
`@vandal-websites/robots-sitemap` serves `/robots.txt` (crawlable only on the
canonical host) and `/sitemap-index.xml`.

## Client-side policy

Start with semantic HTML and CSS. Use `details`, `dialog`, form controls, `:target`, and CSS states before client JavaScript. A short inline script is allowed when native HTML cannot express a required state transition. Add a Svelte island only when a documented interaction needs hydrated, stateful behavior.

## Assets

Replace the scaffold favicon before release. Bitmaps live in the site's bucket,
never in git. Use the typed default alongside request-time Worker variables:

```ts
import { getSecret, S3_PUBLIC_URL } from "astro:env/server"
import { assetUrl } from "@vandal-websites/sun-ui/astro"

const url = assetUrl(getSecret, path, S3_PUBLIC_URL)
```

## Deployment

Every Stage is the one Cloudflare Worker `mjdtransporte` (`cloudflare.config.ts`):

| Stage        | Deployed as                                                        | KV namespace            |
| ------------ | ------------------------------------------------------------------ | ----------------------- |
| Pull request | Workers Preview `pr-<N>` of `mjdtransporte`                        | `mjdtransporte-pr-<N>`  |
| Staging      | Version of `mjdtransporte-staging` at 100%                         | `mjdtransporte-staging` |
| Production   | The same build re-uploaded with production config, at 100% traffic | `mjdtransporte`         |

CI runs `scripts/deploy.ts`: pull requests create and delete the Preview, a push
to `main` builds once and uploads the staging Version, and a release promotes
that build to production without rebuilding.

Staging and Preview URLs sit behind Cloudflare Access. The first staging deploy
adds `mjdtransporte-staging` to the
`Protect staging websites` application. This site has no domain yet, so only the Worker is protected; when a domain is bound, add `stagingHostname: "beta.<domain>"` to `cloudflare.config.ts` and remove `workersDev`. The step needs the
`Access: Apps and Policies Edit` permission on `CLOUDFLARE_API_TOKEN`
(docs/guides/provision-new-site-and-rotate-secrets.md).
