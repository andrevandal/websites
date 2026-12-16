import { access, readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { describe, expect, test } from "bun:test"
import { defineSiteConfig } from "./cloudflare-defaults.ts"

type Worker = {
  name: string
  compatibilityDate: string
  observability: { enabled: boolean; traces: { enabled: boolean } }
  previewUrls?: boolean
  workersDev: boolean
}
type Config = (ctx: { isPreview: boolean; mode: string }) => { worker: Worker }

const WEBSITES = join(import.meta.dir, "../websites")

const resolveConfig = (config: unknown, isPreview = false) =>
  (config as Config)({ isPreview, mode: "production" }).worker

const exists = async (path: string) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const loadSites = async () =>
  Promise.all(
    (await readdir(WEBSITES)).map(async name => {
      const dir = join(WEBSITES, name)
      // The websites are discovered at run time, so the import cannot be static.
      const { default: config } = await import(
        join(dir, "cloudflare.config.ts")
      )

      return {
        dir,
        worker: resolveConfig(config),
        cms: await exists(join(dir, "emdash-env.d.ts")),
      }
    })
  )

describe("defineSiteConfig", () => {
  test("observes production requests only when a site opts in", () => {
    for (const [observability, enabled] of [
      [undefined, false],
      [false, false],
      [true, true],
    ] as const) {
      const { observability: result } = resolveConfig(
        defineSiteConfig({ name: "site", observability })
      )

      expect(result.enabled).toBe(enabled)
      expect(result.traces.enabled).toBe(enabled)
    }
  })

  test("never observes a preview, even for a site that opts in", () => {
    const { observability } = resolveConfig(
      defineSiteConfig({ name: "site", observability: true }),
      true
    )

    expect(observability).toMatchObject({
      enabled: false,
      traces: { enabled: false },
    })
  })

  test("serves nothing on workers.dev and exposes no preview URLs in production or staging", () => {
    expect(resolveConfig(defineSiteConfig({ name: "site" }))).toMatchObject({
      workersDev: false,
      previewUrls: false,
    })
  })

  test("serves a site on workers.dev only when it opts in", () => {
    expect(
      resolveConfig(defineSiteConfig({ name: "site", workersDev: true }))
    ).toMatchObject({ workersDev: true, previewUrls: false })
  })

  test("leaves the address of a PR preview to cf", () => {
    const preview = resolveConfig(defineSiteConfig({ name: "site" }), true)

    expect(preview.workersDev).toBe(false)
    expect(preview).not.toHaveProperty("previewUrls")
  })

  test("carries the staging hostname beside the config cf reads", () => {
    const config = defineSiteConfig({
      name: "site",
      stagingHostname: "beta.site.com.br",
    })

    expect(config.stagingHostname).toBe("beta.site.com.br")
    expect(resolveConfig(config)).not.toHaveProperty("stagingHostname")
  })

  test("uses a compatibility date that has already begun", () => {
    const { compatibilityDate } = resolveConfig(
      defineSiteConfig({ name: "site" })
    )

    expect(compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Date.parse(compatibilityDate)).toBeLessThanOrEqual(Date.now())
  })
})

describe("website configs", () => {
  test("every Worker is named after its website", async () => {
    for (const { dir, worker } of await loadSites())
      expect(worker.name).toBe(basename(dir))
  })

  test("production observability is on for the EmDash sites and no others", async () => {
    for (const { worker, cms } of await loadSites())
      expect(worker.observability.enabled).toBe(cms)
  })

  test("no website is served on workers.dev or exposes preview URLs", async () => {
    for (const { worker } of await loadSites())
      expect(worker).toMatchObject({ workersDev: false, previewUrls: false })
  })
})
