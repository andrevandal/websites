# MJD Cometa Transporte Website

Astro SSR website deployed to Cloudflare Workers. A one-page institutional site for MJD Cometa Transporte, a freight carrier between São Paulo and the Northeast. The only call to action is a quote request through WhatsApp.

## Stack

- Astro SSR on Cloudflare Workers + Assets
- Tailwind CSS v4 via `@tailwindcss/vite`, with the IDV palette as `sun-*`, `platinum-*`, `grey-*` and `carbon-*` tokens in `src/styles/global.css`
- Figtree through the Astro font provider
- `@vandal-websites/sun-ui` for the layout, `SunPicture`, `SunIcon` and scroll-reveal animation
- `astro-iconset` with local SVG icons in `src/icons/`

## Structure

```text
websites/mjdtransporte/
├── public/
│   ├── brand/                 logos from the IDV (SVG)
│   └── favicon.svg
├── src/
│   ├── assets/faq.svg
│   ├── components/            Header, Footer, Button, RouteMap, FleetArt, ...
│   │   └── sections/          one file per home-page section
│   ├── data/site.ts           every fact and line of copy; `null` = not supplied yet
│   ├── icons/
│   ├── layouts/Layout.astro
│   ├── pages/index.astro      home page + JSON-LD
│   ├── styles/global.css      palette tokens, motion
│   └── utils/images.ts        `fileUrl` for bucket assets
├── astro.config.js
├── cloudflare.config.ts
├── moon.yml
└── tsconfig.json
```

## Content to supply

Edit `src/data/site.ts`; empty fields are omitted from the page.

- RNTRC number (`company.rntrc`), capacity and pallets per vehicle, Petrolina address zip.
- Photos. The photos below are in the site bucket and set in `src/data/site.ts`. Every photo field holds the full bucket key. A null photo shows a placeholder, and Fleet keeps its line drawing. To replace a photo, upload a file with the same key.

  | Bucket key                            | Field                                       |
  | ------------------------------------- | ------------------------------------------- |
  | `images/hero.jpg` (2880x968)          | `hero.photo`                                |
  | `images/manifesto.jpg` (1600x1400)    | `about.photo`                               |
  | `images/cargas/<slug>.jpg` (1000x750) | `cargo.items[].photo`                       |
  | `images/frota/<id>.jpg` (4:3)         | `fleet.vehicles[].photo` (`carreta`, `bau`) |
  | `og-image.png`                        | default social image (see `Layout.astro`)   |

- Who owns the photos and the logos (to confirm with the client).

- The mailbox `company.email` and the Instagram profile.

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

Logos are committed SVGs. Bitmaps live in the site's bucket, never in git. Render them with `SunPicture` and a bucket URL from `fileUrl` (`src/utils/images.ts`), which reads the typed default and the request-time Worker variables:

```astro
---
import { SunPicture } from "@vandal-websites/sun-ui/astro"
import { fileUrl } from "#/utils/images"
---

<SunPicture src={fileUrl("images/hero.jpg")} alt="" width={1280} height={430} />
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
