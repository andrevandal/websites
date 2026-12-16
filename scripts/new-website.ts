import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { consola } from "consola"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"

type WebsiteOptions = {
  slug: string
  title?: string
  description?: string
  font?: string
  dryRun?: boolean
}

type ResolvedOptions = Required<Omit<WebsiteOptions, "dryRun">> & {
  dryRun: boolean
}

const SLUG = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/

const validateSlug = (slug: string) => {
  if (slug !== slug.toLowerCase())
    throw new Error("Website slug must be lowercase.")
  if (!SLUG.test(slug)) {
    throw new Error(
      "Website slug must match lowercase letters/numbers separated by one dot or hyphen."
    )
  }
}

// Cloudflare Worker names use the first label of a domain-style slug.
const workerNameForSlug = (slug: string): string => slug.split(".")[0]!

const fontVariable = (font: string) =>
  `--font-${font.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`

const resolveOptions = (options: WebsiteOptions): ResolvedOptions => {
  validateSlug(options.slug)
  const title = options.title ?? options.slug.replaceAll(/[.-]/g, " ")
  return {
    slug: options.slug,
    title,
    description: options.description ?? `${title} website.`,
    font: options.font ?? "Inter",
    dryRun: options.dryRun ?? false,
  }
}

const sortObject = <T>(entries: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))
  )

const renderPackageJson = (options: ResolvedOptions) => {
  const dependencies = sortObject({
    "@astrojs/check": "catalog:astro",
    "@astrojs/cloudflare": "catalog:astro",
    "@vandal-websites/robots-sitemap": "workspace:*",
    "@astrojs/ts-plugin": "catalog:astro",
    "@vandal-websites/sun-ui": "workspace:*",
    "@tailwindcss/typography": "catalog:tailwind",
    "@tailwindcss/vite": "catalog:tailwind",
    astro: "catalog:astro",
    "astro-iconset": "catalog:astro",
    tailwindcss: "catalog:tailwind",
    typescript: "catalog:typescript",
  })
  const devDependencies = sortObject({
    "@astrojs/svelte": "catalog:svelte",
    svelte: "catalog:svelte",
    vite: "catalog:vite",
  })

  return `${JSON.stringify(
    {
      name: `@vandal-websites/${options.slug}`,
      version: "0.1.0",
      private: true,
      license: "SEE LICENSE IN CONTENT-LICENSE.md",
      type: "module",
      dependencies,
      devDependencies,
    },
    null,
    2
  )}\n`
}

const renderMoon = (options: ResolvedOptions) => `layer: "application"
language: "astro"
tags:
  - "cloudflare"

project:
  title: ${JSON.stringify(options.slug)}
  description: ${JSON.stringify(options.description)}
tasks:
  astro:
    command: astro

  dev:
    command: astro dev
    preset: server
    dependsOn:
      - ^:build

  check:
    command: astro check
    inputs:
      - "@globs(typescript)"
      - "@globs(sources)"
      - "./astro.config.js"
      - "./cloudflare.config.ts"
      - "$S3_PUBLIC_URL"
      - "/packages/sun-ui/src/**/*"
    dependsOn:
      - ^:build

  build:
    command: astro build
    inputs:
      - "@globs(sources)"
      - "@globs(public)"
      - "@globs(typescript)"
      - "/packages/sun-ui/src/**/*"
      - "./astro.config.js"
      - "./cloudflare.config.ts"
      - "$CLOUDFLARE_PREVIEW_BUILD"
      - "$S3_PUBLIC_URL"
    outputs:
      - .cloudflare/output
    dependsOn:
      - check

  preview:
    command: astro preview
    preset: server
    dependsOn:
      - build

  test:
    command: "bun test --isolate --pass-with-no-tests"
    inputs:
      - "@globs(tests)"
      - "@globs(typescript)"
      - "@globs(sources)"
      - "bunfig.toml"
      - "/bunfig.toml"
      - "/packages/sun-ui/src/**/*"

  typecheck:
    inputs:
      - "@globs(typescript)"
      - "@globs(sources)"
      - "@globs(tests)"
      - "/packages/sun-ui/src/**/*"
    dependsOn:
      - check

workspace:
  inheritedTasks:
    # Client sites are not in coverage.config.ts; their tests still run in \`test\`.
    exclude:
      - coverage
`

const renderAstroConfig = (
  options: ResolvedOptions
) => `import { defineConfig, envField, fontProviders } from "astro/config"
import sunUIAstroIntegration from "@vandal-websites/sun-ui/astro-integration"
import { robotsSitemap } from "@vandal-websites/robots-sitemap"
import cloudflare from "@astrojs/cloudflare"
import tailwindcss from "@tailwindcss/vite"

process.env.S3_PUBLIC_URL ||= "https://files.vandal.services/${options.slug}"

const CANONICAL_SITE_URL = "https://${options.slug}"

export default defineConfig({
  output: "server",
  adapter: cloudflare({
    sessionKVBindingName: "SESSION",
    imageService: "passthrough",
    prerenderEnvironment: "node",
  }),
  fonts: [
    {
      name: ${JSON.stringify(options.font)},
      provider: fontProviders.google(),
      cssVariable: "${fontVariable(options.font)}",
      weights: ["400", "500", "600", "700"],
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
`

const renderTsConfig = (options: ResolvedOptions) =>
  `${JSON.stringify(
    {
      extends: ["astro/tsconfigs/strict", "../../tsconfig.bundler.json"],
      compilerOptions: {
        paths: {
          "@components/*": ["./src/components/*"],
          "@assets/*": ["./src/assets/*"],
          "@styles/*": ["./src/styles/*"],
          "@layouts/*": ["./src/layouts/*"],
          "@pages/*": ["./src/pages/*"],
          "@utils": ["./src/utils"],
          "@utils/*": ["./src/utils/*"],
          "@/*": ["./src/*"],
        },
        outDir: `../../.moon/cache/types/websites/${options.slug}`,
        plugins: [{ name: "@astrojs/ts-plugin" }],
      },
      include: [".astro/types.d.ts", "**/*"],
      exclude: ["dist", "astro.config.js", "cloudflare.config.ts"],
      references: [
        { path: "../../packages/robots-sitemap" },
        { path: "../../packages/sun-ui" },
      ],
    },
    null,
    2
  )}\n`

// A domain-style slug names the production host, so staging is `beta.<slug>`;
// a slug without a dot has no domain yet and no staging host to protect.
const stagingHostnameForSlug = (slug: string): string | undefined =>
  slug.includes(".") ? `beta.${slug}` : undefined

const renderCloudflareConfig = (options: ResolvedOptions) => {
  const stagingHostname = stagingHostnameForSlug(options.slug)

  return `import { defineSiteConfig } from "../../scripts/cloudflare-defaults.ts"

// A new site has no domain yet: remove workersDev when one is bound.
export default defineSiteConfig({
  name: ${JSON.stringify(workerNameForSlug(options.slug))},
  workersDev: true,${stagingHostname ? `\n  stagingHostname: ${JSON.stringify(stagingHostname)},` : ""}
})
`
}

const renderGlobalCss = (options: ResolvedOptions) => `@import "tailwindcss";
@plugin "@tailwindcss/typography";
@source "../../../../packages/sun-ui/src";

@theme {
  --font-sans: var(${fontVariable(options.font)}), ui-sans-serif, system-ui, sans-serif;
}

@utility container {
  width: 100%;
  margin-inline: auto;
  padding-inline: --spacing(4);

  @variant lg {
    max-width: 1024px;
    padding-inline: --spacing(8);
  }

  @variant xl {
    max-width: 1280px;
  }
}
`

const renderLayout = (options: ResolvedOptions) => `---
import "@/styles/global.css"
import { Font } from "astro:assets"
import { getSecret, S3_PUBLIC_URL } from "astro:env/server"
import { assetUrl, SunLayout } from "@vandal-websites/sun-ui/astro"

interface Props {
  title: string
  description?: string
  image?: string
}

const {
  title,
  description,
  image = assetUrl(getSecret, "og-image.png", S3_PUBLIC_URL),
} = Astro.props
---

<SunLayout
  title={title}
  description={description}
  image={new URL(image, Astro.url).toString()}
  url={Astro.url}
>
  <Font cssVariable="${fontVariable(options.font)}" preload slot="close-head" />
  <slot />
</SunLayout>
`

const renderIndex = (options: ResolvedOptions) => `---
import Layout from "@layouts/Layout.astro"

const title = ${JSON.stringify(options.title)}
const description = ${JSON.stringify(options.description)}
---

<Layout title={title} description={description}>
  <main class="container min-h-screen justify-center py-16">
    <h1 class="text-4xl font-semibold">{title}</h1>
  </main>
</Layout>
`

const renderReadme = (options: ResolvedOptions) => `# ${options.title} Website

Astro SSR website deployed to Cloudflare Workers.

## Stack

- Astro SSR on Cloudflare Workers + Assets
- Tailwind CSS v4 via \`@tailwindcss/vite\`
- \`@vandal-websites/sun-ui\` for shared layout, image, icon, and button primitives
- \`astro-iconset\` with local SVG icons in \`src/icons/\`
- Svelte 5 integration for isolated interactions that require hydration

## Structure

\`\`\`text
websites/${options.slug}/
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
\`\`\`

## Local development

Run from repository root:

\`\`\`sh
moon run ${options.slug}:dev
moon run ${options.slug}:check
moon run ${options.slug}:typecheck
moon run ${options.slug}:build
\`\`\`

## Configuration

The site ID is the folder name and the canonical host is \`CANONICAL_SITE_URL\`
in \`astro.config.js\`. That config also declares the public server variable
\`S3_PUBLIC_URL\` with the site's bucket default, preserving nonempty build-time
overrides. This non-CMS site needs no Infisical export or mandatory runtime secret.
Deploys attach Worker variables at request time through \`getSecret\`, so one build
serves every Stage:

| Variable | Source |
| --- | --- |
| \`S3_PUBLIC_URL\` | Typed public default from \`astro.config.js\`; runtime S3 variables can override the asset base. |
| \`IMAGES_BASE_URL\` | CI-injected public Worker variable. |

Google Analytics IDs, if any, are committed in the layout.
\`@vandal-websites/robots-sitemap\` serves \`/robots.txt\` (crawlable only on the
canonical host) and \`/sitemap-index.xml\`.

## Client-side policy

Start with semantic HTML and CSS. Use \`details\`, \`dialog\`, form controls, \`:target\`, and CSS states before client JavaScript. A short inline script is allowed when native HTML cannot express a required state transition. Add a Svelte island only when a documented interaction needs hydrated, stateful behavior.

## Assets

Replace the scaffold favicon before release. Bitmaps live in the site's bucket,
never in git. Use the typed default alongside request-time Worker variables:

\`\`\`ts
import { getSecret, S3_PUBLIC_URL } from "astro:env/server"
import { assetUrl } from "@vandal-websites/sun-ui/astro"

const url = assetUrl(getSecret, path, S3_PUBLIC_URL)
\`\`\`

## Deployment

Every Stage is the one Cloudflare Worker \`${workerNameForSlug(options.slug)}\` (\`cloudflare.config.ts\`):

| Stage | Deployed as | KV namespace |
| --- | --- | --- |
| Pull request | Workers Preview \`pr-<N>\` of \`${workerNameForSlug(options.slug)}\` | \`${workerNameForSlug(options.slug)}-pr-<N>\` |
| Staging | Version of \`${workerNameForSlug(options.slug)}-staging\` at 100% | \`${workerNameForSlug(options.slug)}-staging\` |
| Production | The same build re-uploaded with production config, at 100% traffic | \`${workerNameForSlug(options.slug)}\` |

CI runs \`scripts/deploy.ts\`: pull requests create and delete the Preview, a push
to \`main\` builds once and uploads the staging Version, and a release promotes
that build to production without rebuilding.

Staging and Preview URLs sit behind Cloudflare Access. The first staging deploy
adds \`${workerNameForSlug(options.slug)}-staging\`${stagingHostnameForSlug(options.slug) ? ` and the \`stagingHostname\` declared in \`cloudflare.config.ts\` (\`${stagingHostnameForSlug(options.slug)}\`)` : ""} to the
\`Protect staging websites\` application${stagingHostnameForSlug(options.slug) ? "" : `. This site has no domain yet, so only the Worker is protected; when a domain is bound, add \`stagingHostname: "beta.<domain>"\` to \`cloudflare.config.ts\` and remove \`workersDev\``}. The step needs the
\`Access: Apps and Policies Edit\` permission on \`CLOUDFLARE_API_TOKEN\`
(docs/guides/provision-new-site-and-rotate-secrets.md).
`

const favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#18181b"/><path fill="#fff" d="M32 14 48 48H16z"/></svg>\n`

const exists = async (path: string) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const readRoot = async (root: string, path: string) => ({
  path: join(root, path),
  content: await readFile(join(root, path), "utf8"),
})

const alreadyRegistered = (slug: string) =>
  new Error(
    `Website websites/${slug} is already registered without a site directory. Resolve the stale registration first.`
  )

const sortedWebsites = (websites: string[], slug: string) => {
  if (websites.includes(slug)) throw alreadyRegistered(slug)
  return [...websites, slug].toSorted((a, b) => a.localeCompare(b))
}

const sortWebsiteEntries = <T>(
  entries: Record<string, T>
): Record<string, T> => {
  const nonWebsiteEntries = Object.entries(entries).filter(
    ([key]) => !key.startsWith("websites/")
  )
  const websiteEntries = Object.entries(entries)
    .filter(([key]) => key.startsWith("websites/"))
    .sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries([...nonWebsiteEntries, ...websiteEntries])
}

const updateReleaseConfig = (content: string, slug: string) => {
  const config = JSON.parse(content) as { packages: Record<string, unknown> }
  config.packages[`websites/${slug}`] = {
    "changelog-path": "CHANGELOG.md",
    "release-type": "node",
    component: slug,
    "include-component-in-tag": true,
  }
  config.packages = sortWebsiteEntries(config.packages)
  return `${JSON.stringify(config, null, 2)}\n`
}

const updateManifest = (content: string, slug: string) => {
  const manifest = JSON.parse(content) as Record<string, string>
  manifest[`websites/${slug}`] = "0.1.0"
  return `${JSON.stringify(sortWebsiteEntries(manifest), null, 2)}\n`
}

const registeredWebsiteSlugs = (content: string) => {
  const { packages } = JSON.parse(content) as {
    packages: Record<string, unknown>
  }
  return Object.keys(packages).flatMap(path =>
    path.startsWith("websites/") ? [path.slice("websites/".length)] : []
  )
}

const ensureUniqueWorkerName = async (root: string, slug: string) => {
  const worker = workerNameForSlug(slug)
  const sites = await readdir(join(root, "websites"))
  const workers = await Promise.all(
    sites.map(async site => {
      const path = join(root, "websites", site, "cloudflare.config.ts")
      if (!(await exists(path))) return { site, name: undefined }
      // Every site config names its Worker with a string literal; reading the
      // text keeps this check from executing the config.
      const name = (await readFile(path, "utf8")).match(
        /\bname:\s*"(?<name>[^"]+)"/
      )?.groups?.["name"]
      if (!name) throw new Error(`${path} has no literal Worker name.`)
      return { site, name }
    })
  )
  const conflict = workers.find(entry => entry.name === worker)
  if (conflict) {
    throw new Error(
      `Website slug "${slug}" would deploy as Worker "${worker}", which websites/${conflict.site} already uses. Choose a distinct first dot segment.`
    )
  }
}

const updateCustomDomains = (content: string, slug: string) => {
  const worker = workerNameForSlug(slug)
  const match = content.match(
    /const CUSTOM_DOMAINS: Record<string, string> = \{\n(?<entries>[\s\S]*?)\}/
  )
  if (!match?.groups) throw new Error("deploy.ts has no CUSTOM_DOMAINS record.")
  const key = /^[a-z_$][a-z0-9_$]*$/.test(worker)
    ? worker
    : JSON.stringify(worker)
  if (new RegExp(`^\\s*"?${worker}"?:`, "m").test(match.groups["entries"]!))
    throw alreadyRegistered(slug)
  return content.replace(
    match[0],
    `${match[0].slice(0, -1)}  ${key}: ${JSON.stringify(`https://${slug}`)},\n}`
  )
}

const replaceTargetList = (
  content: string,
  pattern: RegExp,
  slug: string,
  label: string
) => {
  const match = content.match(pattern)
  if (!match?.groups || match.index === undefined)
    throw new Error(`${label} has no target list.`)
  const targets = match.groups["targets"]!.split(",")
    .map(value => value.trim())
    .filter(Boolean)
  const fixed = targets.filter(target => target === "images")
  const websites = sortedWebsites(
    targets.filter(target => target !== "images"),
    slug
  )
  const [matched] = match
  return `${content.slice(0, match.index)}${match.groups["prefix"]}[${[...fixed, ...websites].join(", ")}]${content.slice(match.index + matched.length)}`
}

const updateManualTargets = (content: string, slug: string) =>
  replaceTargetList(
    content,
    /(?<prefix>target:[\s\S]*?options:\s*)\[(?<targets>[^\]]*)\]/,
    slug,
    "Manual deploy workflow"
  )

const updateCleanupMatrix = (content: string, slug: string) =>
  replaceTargetList(
    content,
    /(?<prefix>target:\s*)\[(?<targets>[^\]]*)\]/,
    slug,
    "Preview cleanup workflow"
  )

const updateReleaseWorkflow = (content: string, slug: string) => {
  const match = content.match(/^(?<prefix>\s*sites=')(?<entries>\[.*\])'$/m)
  if (!match?.groups)
    throw new Error("Release workflow has no released websites list.")
  const sites = JSON.parse(match.groups["entries"]!) as string[]
  if (sites.includes(slug)) throw alreadyRegistered(slug)
  return content.replace(
    match[0],
    `${match.groups["prefix"]}${JSON.stringify([...sites, slug]).replaceAll(",", ", ")}'`
  )
}

const updateReadme = (content: string, slug: string) => {
  const heading = "### Websites"
  const start = content.indexOf(heading)
  if (start === -1) throw new Error("README has no Websites section.")
  const nextHeading = content.indexOf("\n### ", start + heading.length)
  const end = nextHeading === -1 ? content.length : nextHeading
  const section = content.slice(start, end)
  const entries = [
    ...section.matchAll(
      /^- \*\*`websites\/(?<siteSlug>[^`]+)`\*\*.*(?:\n  .*)*/gm
    ),
  ].map(match => ({ slug: match.groups?.siteSlug ?? "", text: match[0] }))
  if (entries.some(entry => entry.slug === slug)) throw alreadyRegistered(slug)
  entries.push({
    slug,
    text: `- **\`websites/${slug}\`** - Astro site, deployed to Cloudflare Workers.`,
  })
  entries.sort((a, b) => a.slug.localeCompare(b.slug))
  const replacement = `${heading}\n\n${entries.map(entry => entry.text).join("\n")}\n`
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`
}

const createWebsite = async (root: string, rawOptions: WebsiteOptions) => {
  const options = resolveOptions(rawOptions)
  const siteRoot = join(root, "websites", options.slug)
  if (await exists(siteRoot)) {
    throw new Error(
      `Website directory already exists: websites/${options.slug}`
    )
  }

  const releaseConfig = await readRoot(root, "release-please-config.json")
  const manifest = await readRoot(root, ".release-please-manifest.json")
  const manifestEntries = JSON.parse(manifest.content) as Record<string, string>
  if (
    registeredWebsiteSlugs(releaseConfig.content).includes(options.slug) ||
    Object.hasOwn(manifestEntries, `websites/${options.slug}`)
  )
    throw alreadyRegistered(options.slug)
  await ensureUniqueWorkerName(root, options.slug)
  const [
    manualWorkflow,
    cleanupWorkflow,
    releaseWorkflow,
    readme,
    deployScript,
  ] = await Promise.all(
    [
      ".github/workflows/deploy-manual.yml",
      ".github/workflows/pr-preview-cleanup.yml",
      ".github/workflows/release.yml",
      "README.md",
      "scripts/deploy.ts",
    ].map(path => readRoot(root, path))
  )

  // Every registration is computed before anything is written, so a slug
  // already present in any of them leaves the repository untouched.
  const writes: [string, string][] = [
    [join(siteRoot, "package.json"), renderPackageJson(options)],
    [join(siteRoot, "moon.yml"), renderMoon(options)],
    [join(siteRoot, "astro.config.js"), renderAstroConfig(options)],
    [join(siteRoot, "tsconfig.json"), renderTsConfig(options)],
    [join(siteRoot, "cloudflare.config.ts"), renderCloudflareConfig(options)],
    [join(siteRoot, "src/styles/global.css"), renderGlobalCss(options)],
    [join(siteRoot, "src/layouts/Layout.astro"), renderLayout(options)],
    [join(siteRoot, "src/pages/index.astro"), renderIndex(options)],
    [join(siteRoot, "public/favicon.svg"), favicon],
    [join(siteRoot, "README.md"), renderReadme(options)],
    [
      releaseConfig.path,
      updateReleaseConfig(releaseConfig.content, options.slug),
    ],
    [manifest.path, updateManifest(manifest.content, options.slug)],
    [
      manualWorkflow!.path,
      updateManualTargets(manualWorkflow!.content, options.slug),
    ],
    [
      cleanupWorkflow!.path,
      updateCleanupMatrix(cleanupWorkflow!.content, options.slug),
    ],
    [
      releaseWorkflow!.path,
      updateReleaseWorkflow(releaseWorkflow!.content, options.slug),
    ],
    [readme!.path, updateReadme(readme!.content, options.slug)],
    [
      deployScript!.path,
      updateCustomDomains(deployScript!.content, options.slug),
    ],
  ]

  const paths = writes.map(([path]) => relative(root, path))
  if (options.dryRun) return paths
  await Promise.all(
    writes.map(async ([path, content]) => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content)
    })
  )
  return paths
}

if (import.meta.main) {
  const args = await yargs(hideBin(process.argv))
    .scriptName("website:new")
    .command("$0 <slug>", "Create a website workspace", builder =>
      builder.positional("slug", {
        describe: "Lowercase worker and website slug",
        type: "string",
        demandOption: true,
      })
    )
    .option("title", {
      type: "string",
      describe: "HTML and starter-page title",
    })
    .option("description", {
      type: "string",
      describe: "Starter metadata description",
    })
    .option("font", {
      type: "string",
      default: "Inter",
      describe: "Google Font family",
    })
    .option("dry-run", {
      type: "boolean",
      default: false,
      describe: "List writes without changing files",
    })
    .strict()
    .parse()

  try {
    const root = join(import.meta.dir, "..")
    const writes = await createWebsite(root, {
      slug: `${args.slug}`,
      title: args.title,
      description: args.description,
      font: args.font,
      dryRun: args.dryRun,
    })
    for (const path of writes)
      consola.info(`${args.dryRun ? "Would write" : "Wrote"} ${path}`)
    consola.success(
      args.dryRun ? "Dry run complete." : `Created websites/${args.slug}.`
    )
  } catch (error) {
    consola.error((error as Error).message)
    process.exitCode = 1
  }
}

export { createWebsite, validateSlug }
export type { WebsiteOptions }
