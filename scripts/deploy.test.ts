import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  cleanupPreview,
  deployPreview,
  digestDirectory,
  migrateStage,
  nodeFiles,
  parseRolloutSecrets,
  parseStageSecrets,
  readStagingHostname,
  readWorkerName,
  resolvePreviewUrl,
  rolloutSummary,
  runRollout,
  setupPreview,
  stageWorkerName,
  versionDeploy,
  versionUpload,
} from "./deploy"
import type { DeployDeps, RolloutDeps, SetupDeps } from "./deploy"
import type { CmsRolloutResult } from "./cms-rollout"
import type { SeedDb } from "./seed-extensions"
import { createEmDashTestDb, seedEmDashDb } from "./utils/emdash-test-db"

const ACCOUNT_ID = "acct-1"
let previousAccountId: string | undefined

beforeEach(() => {
  previousAccountId = process.env["CLOUDFLARE_ACCOUNT_ID"]
  process.env["CLOUDFLARE_ACCOUNT_ID"] = ACCOUNT_ID
})

afterEach(() => {
  if (previousAccountId === undefined)
    delete process.env["CLOUDFLARE_ACCOUNT_ID"]
  else process.env["CLOUDFLARE_ACCOUNT_ID"] = previousAccountId
})

// The default Worker's config inside a project's Build Output, where the
// build declares bindings without resource ids.
const WORKER_CONFIG = ".cloudflare/output/v1/workers/default/worker.config.json"

const buildOutputConfig = {
  name: "transportugal",
  compatibilityDate: "2025-01-01",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: false,
  previewUrls: false,
  env: { SESSION: { type: "kv" }, ASSETS: { type: "assets" } },
  manifest: {
    type: "complete",
    mainModule: "entry.mjs",
    modules: { "entry.mjs": { type: "esm" } },
  },
}

// What `cf previews deploy` prints on stdout.
const previewJson = (url: string) =>
  JSON.stringify({
    type: "preview",
    version: 1,
    preview_id: "p1",
    preview_name: "pr-42",
    preview_slug: "pr-42",
    preview_urls: [url],
    deployment_id: "d1",
    deployment_urls: [],
  })

const createDeps = (
  stdout = previewJson("https://pr-42-transportugal.account.workers.dev")
) => {
  const calls: string[][] = []
  const execOptions: {
    cwd: string
    env?: Record<string, string> | undefined
  }[] = []
  // What `emdash migrate --status --json` reports for the target database.
  const migrationReport = {
    target: { fingerprint: "fp-1", label: "acct/db" },
    pending: [] as string[],
    unknownApplied: [] as string[],
  }
  const kv = new Map<string, { id: string; values: Map<string, string> }>()
  const d1 = new Map<string, { id: string; rows: string[] }>()
  const r2 = new Map<string, { name: string; objects: Map<string, string> }>()
  const previews = new Set<string>()
  let nextId = 1
  let nextRoot = 1
  const originalConfig = buildOutputConfig
  // The site's Build Output, in memory; cf reads a copy of it from its cwd.
  const files: Record<string, string> = {
    [join(target.siteDir, WORKER_CONFIG)]: JSON.stringify(originalConfig),
  }
  const deps: DeployDeps = {
    exec: async (args, options) => {
      calls.push(args)
      execOptions.push(options)
      if (args[0] === "emdash") {
        return {
          stdout: args.includes("--status")
            ? `Checking migrations...\n${JSON.stringify(migrationReport)}\n`
            : "{}",
          exitCode: 0,
        }
      }
      if (args[2] === "delete") {
        const key = `${args[args.indexOf("--worker") + 1]}:${args[3]}`
        return { stdout: "", exitCode: previews.delete(key) ? 0 : 1 }
      }

      // `cf previews deploy` reads the Build Output from its working directory.
      const { name } = JSON.parse(files[join(options.cwd, WORKER_CONFIG)]!)
      previews.add(`${name}:${args[args.indexOf("--preview-name") + 1]}`)
      return { stdout, exitCode: 0 }
    },
    kv: {
      findOrCreate: async title => {
        const existing = kv.get(title)
        if (existing) return { id: existing.id, created: false }
        const resource = {
          id: `kv-${nextId++}`,
          values: new Map<string, string>(),
        }
        kv.set(title, resource)
        return { id: resource.id, created: true }
      },
      deleteByTitle: async title => kv.delete(title),
    },
    d1: {
      findOrCreate: async name => {
        const existing = d1.get(name)
        if (existing) return { id: existing.id, created: false }
        const resource = { id: `d1-${nextId++}`, rows: [] as string[] }
        d1.set(name, resource)
        return { id: resource.id, created: true }
      },
      deleteByName: async name => d1.delete(name),
    },
    r2: {
      findOrCreate: async name => {
        const existing = r2.get(name)
        if (existing) return { name: existing.name, created: false }
        r2.set(name, { name, objects: new Map<string, string>() })
        return { name, created: true }
      },
      deleteByName: async name => r2.delete(name),
    },
    files: {
      ...nodeFiles,
      read: async path => files[path] ?? "",
      write: async (path, content) => {
        files[path] = content
      },
      tempDir: async () => `/tmp/stage-root-${nextRoot++}`,
      copyDir: async (from, to) => {
        for (const [path, content] of Object.entries(files)) {
          if (path.startsWith(`${from}/`))
            files[join(to, path.slice(from.length))] = content
        }
      },
    },
  }
  // The config of the Build Output copy the last cf command ran in.
  const writtenConfig = () =>
    JSON.parse(files[join(execOptions.at(-1)!.cwd, WORKER_CONFIG)]!)
  const siteConfig = () =>
    JSON.parse(files[join(target.siteDir, WORKER_CONFIG)]!)
  return {
    deps,
    calls,
    execOptions,
    migrationReport,
    kv,
    d1,
    r2,
    previews,
    files,
    writtenConfig,
    siteConfig,
    originalConfig,
  }
}

const target = {
  siteDir: "/repo/websites/transportugal",
  worker: "transportugal",
}

describe("preview resources", () => {
  test.each(["pedrohenridesign", "brunabraz", "kapitaldosdoces"])(
    "%s binds isolated native resources only under previews and reuses edited state",
    async worker => {
      const state = createDeps()
      const previewTarget = {
        ...target,
        worker,
        pr: 42,
        vars: { IMAGES_URL: "https://images.example" },
      }
      await deployPreview(previewTarget, state.deps)
      const first = state.writtenConfig()

      expect(first).toEqual({
        ...state.originalConfig,
        name: `${worker}-staging`,
        env: {
          ...state.originalConfig.env,
          IMAGES_URL: { type: "text", value: "https://images.example" },
          SESSION: { type: "kv", id: state.kv.get(`${worker}-pr-42`)!.id },
          DB: {
            type: "d1",
            id: state.d1.get(`${worker}-pr-42-cms`)!.id,
            name: `${worker}-pr-42-cms`,
          },
          MEDIA: { type: "r2", name: `${worker}-pr-42-media` },
        },
      })
      expect(state.siteConfig()).toEqual(state.originalConfig)

      state.kv.get(`${worker}-pr-42`)!.values.set("session", "signed-in")
      state.d1.get(`${worker}-pr-42-cms`)!.rows.push("CMS edit")
      state.r2
        .get(`${worker}-pr-42-media`)!
        .objects.set("image.jpg", "uploaded bytes")
      await deployPreview(previewTarget, state.deps)

      expect(state.writtenConfig()).toEqual(first)
      expect(state.kv.get(`${worker}-pr-42`)!.values.get("session")).toBe(
        "signed-in"
      )
      expect(state.d1.get(`${worker}-pr-42-cms`)!.rows).toEqual(["CMS edit"])
      expect(
        state.r2.get(`${worker}-pr-42-media`)!.objects.get("image.jpg")
      ).toBe("uploaded bytes")
      expect(state.kv.size).toBe(1)
      expect(state.d1.size).toBe(1)
      expect(state.r2.size).toBe(1)
    }
  )

  test("Worker and PR identities isolate resources", async () => {
    const state = createDeps()
    const ids = new Set<string>()
    for (const worker of ["pedrohenridesign", "brunabraz", "kapitaldosdoces"]) {
      for (const pr of [1, 2]) {
        await deployPreview({ ...target, worker, pr, vars: {} }, state.deps)
        ids.add(state.writtenConfig().env.DB.id)
      }
    }

    expect(ids.size).toBe(6)
    expect(state.kv.size).toBe(6)
    expect([...state.r2.keys()].sort()).toEqual([
      "brunabraz-pr-1-media",
      "brunabraz-pr-2-media",
      "kapitaldosdoces-pr-1-media",
      "kapitaldosdoces-pr-2-media",
      "pedrohenridesign-pr-1-media",
      "pedrohenridesign-pr-2-media",
    ])
  })

  test("generic previews stay KV-only with the build's own bindings kept", async () => {
    const state = createDeps()
    const vars = { IMAGES_BASE_URL: "https://images.example.invalid" }

    expect(
      (await deployPreview({ ...target, pr: 42, vars }, state.deps)).url
    ).toBe("https://pr-42-transportugal.account.workers.dev")
    expect(state.writtenConfig()).toEqual({
      ...state.originalConfig,
      name: "transportugal-staging",
      env: {
        ...state.originalConfig.env,
        IMAGES_BASE_URL: { type: "text", value: vars.IMAGES_BASE_URL },
        SESSION: { type: "kv", id: state.kv.get("transportugal-pr-42")!.id },
      },
    })
    expect(state.siteConfig()).toEqual(state.originalConfig)
    expect(state.d1.size).toBe(0)
    expect(state.r2.size).toBe(0)
    expect(state.previews.has("transportugal-staging:pr-42")).toBe(true)
  })

  test("refuses a Build Output without a SESSION KV binding before cf can provision one", async () => {
    const state = createDeps()
    const { SESSION: _session, ...env } = state.originalConfig.env
    state.files[join(target.siteDir, WORKER_CONFIG)] = JSON.stringify({
      ...state.originalConfig,
      env,
    })

    await expect(
      deployPreview({ ...target, pr: 42, vars: {} }, state.deps)
    ).rejects.toThrow("no SESSION KV binding")
    expect(state.calls).toEqual([])
    expect(state.previews.size).toBe(0)
  })

  test.each(["pedrohenridesign", "brunabraz", "transportugal"])(
    "%s cleanup is exact and repeated cleanup reports absent resources",
    async worker => {
      const state = createDeps()
      for (const pr of [41, 42])
        await deployPreview({ ...target, worker, pr, vars: {} }, state.deps)

      state.kv.set(worker, { id: "prod-session", values: new Map() })
      state.d1.set(`${worker}-cms`, { id: "prod-db", rows: ["production"] })
      state.r2.set(`${worker}-media`, {
        name: `${worker}-media`,
        objects: new Map([["prod.jpg", "production"]]),
      })
      const selected = worker !== "transportugal"

      expect(
        await cleanupPreview({ ...target, worker, pr: 42 }, state.deps)
      ).toEqual({
        previewDeleted: true,
        kvDeleted: true,
        ...(selected ? { d1Deleted: true, r2Deleted: true } : {}),
      })
      expect(
        await cleanupPreview({ ...target, worker, pr: 42 }, state.deps)
      ).toEqual({
        previewDeleted: false,
        kvDeleted: false,
        ...(selected ? { d1Deleted: false, r2Deleted: false } : {}),
      })
      expect(state.previews.has(`${worker}-staging:pr-41`)).toBe(true)
      expect(state.kv.has(`${worker}-pr-41`)).toBe(true)
      expect(state.kv.has(worker)).toBe(true)
      expect(state.d1.get(`${worker}-cms`)!.rows).toEqual(["production"])
      expect(state.r2.get(`${worker}-media`)!.objects.get("prod.jpg")).toBe(
        "production"
      )
      expect(state.d1.has(`${worker}-pr-42-cms`)).toBe(false)
      expect(state.r2.has(`${worker}-pr-42-media`)).toBe(false)

      if (selected) {
        expect(state.d1.has(`${worker}-pr-41-cms`)).toBe(true)
        expect(state.r2.has(`${worker}-pr-41-media`)).toBe(true)
      }
    }
  )

  test.each([undefined, 0, -1, 1.5, NaN, Infinity])(
    "invalid PR %p rejects before any dependency call",
    async pr => {
      let touched = false
      const unavailable = async (): Promise<never> => {
        touched = true
        throw new Error("dependency touched")
      }
      const deps: DeployDeps = {
        exec: unavailable,
        kv: { findOrCreate: unavailable, deleteByTitle: unavailable },
        d1: { findOrCreate: unavailable, deleteByName: unavailable },
        r2: { findOrCreate: unavailable, deleteByName: unavailable },
        files: {
          read: unavailable,
          write: unavailable,
          copyDir: unavailable,
          tempDir: unavailable,
        },
      }

      await expect(
        deployPreview(
          { ...target, worker: "pedrohenridesign", pr, vars: {} },
          deps
        )
      ).rejects.toThrow("--pr")
      await expect(
        cleanupPreview({ ...target, worker: "pedrohenridesign", pr }, deps)
      ).rejects.toThrow("--pr")
      expect(touched).toBe(false)
    }
  )
})

describe("core migrations in previews", () => {
  const pedro = { ...target, worker: "pedrohenridesign", pr: 42, vars: {} }

  test("pedrohenridesign applies pending migrations to the PR database, pinned to the reported fingerprint, before cf previews deploy", async () => {
    const state = createDeps()
    state.migrationReport.pending = ["001_initial", "002_media_status"]

    const { databaseId, bucketName } = await deployPreview(pedro, state.deps)

    const databaseArgs = ["--d1", databaseId!, "--account-id", ACCOUNT_ID]

    expect(state.calls).toEqual([
      ["emdash", "migrate", "--status", "--json", ...databaseArgs],
      [
        "emdash",
        "migrate",
        "--json",
        "--expected-target-fingerprint",
        "fp-1",
        ...databaseArgs,
      ],
      ["cf", "previews", "deploy", "--prebuilt", "--preview-name", "pr-42"],
    ])
    expect(databaseId).toBe(state.d1.get("pedrohenridesign-pr-42-cms")!.id)
    expect(bucketName).toBe("pedrohenridesign-pr-42-media")
  })

  test("brunabraz migrates its PR database like pedrohenridesign", async () => {
    const state = createDeps()
    state.migrationReport.pending = ["001_initial"]

    await deployPreview({ ...pedro, worker: "brunabraz" }, state.deps)

    expect(state.calls.map(args => args.slice(0, 3).join(" "))).toEqual([
      "emdash migrate --status",
      "emdash migrate --json",
      "cf previews deploy",
    ])
  })

  test("makes no apply call when nothing is pending", async () => {
    const state = createDeps()

    await deployPreview(pedro, state.deps)

    expect(state.calls.map(args => args.slice(0, 3).join(" "))).toEqual([
      "emdash migrate --status",
      "cf previews deploy",
    ])
  })

  test("refuses a database with migrations unknown to the build and never deploys the preview", async () => {
    const state = createDeps()
    state.migrationReport.pending = ["002_media_status"]
    state.migrationReport.unknownApplied = ["999_from_the_future"]

    await expect(deployPreview(pedro, state.deps)).rejects.toThrow(
      "999_from_the_future"
    )

    expect(state.calls.map(args => args[0])).toEqual(["emdash"])
    expect(state.previews.size).toBe(0)
  })

  test("fails before touching the database when the account id is missing", async () => {
    const state = createDeps()
    delete process.env["CLOUDFLARE_ACCOUNT_ID"]

    await expect(deployPreview(pedro, state.deps)).rejects.toThrow(
      "CLOUDFLARE_ACCOUNT_ID is required"
    )

    expect(state.calls).toEqual([])
  })
})

describe("migrateStage", () => {
  const stageSecrets = {
    TURSO_DATABASE_URL: "libsql://pedro-staging.example.turso.io",
    TURSO_AUTH_TOKEN: "token-123",
  }
  const libsqlManifest = {
    version: 1,
    database: {
      executorEntrypoint: "emdash/internal/db/libsql-migrations",
      executorConfig: {
        url: "libsql://unset",
        authTokenEnv: "TURSO_AUTH_TOKEN",
      },
    },
  }

  const stageDeps = (migrations: string[]) => {
    const calls: {
      args: string[]
      env?: Record<string, string> | undefined
    }[] = []
    const { deps } = createVersionDeps()
    const migrateDeps: DeployDeps = {
      ...deps,
      exec: async (args, options) => {
        calls.push({ args, env: options.env })
        return {
          stdout: args.includes("--status")
            ? JSON.stringify({
                target: { fingerprint: "fp-turso", label: "turso/staging" },
                pending: migrations,
                unknownApplied: [],
              })
            : "{}",
          exitCode: 0,
        }
      },
    }
    return { calls, deps: migrateDeps }
  }

  const writeManifest = async (manifest: object) => {
    const directory = await mkdtemp(join(tmpdir(), "emdash-manifest-"))
    const manifestPath = join(directory, "migrations.json")
    await writeFile(manifestPath, JSON.stringify(manifest))
    return manifestPath
  }

  test("migrates through a manifest copy carrying the stage URL and leaves the build manifest untouched", async () => {
    const manifestPath = await writeManifest(libsqlManifest)
    const { calls, deps } = stageDeps(["001_initial"])

    const applied = await migrateStage(
      {
        siteDir: "/repo/websites/pedrohenridesign",
        manifestPath,
        secrets: stageSecrets,
      },
      deps
    )

    expect(applied).toEqual(["001_initial"])

    const tempManifestPath =
      calls[0]!.args[calls[0]!.args.indexOf("--manifest") + 1]!

    expect(tempManifestPath).not.toBe(manifestPath)
    expect(JSON.parse(await readFile(tempManifestPath, "utf-8"))).toEqual({
      ...libsqlManifest,
      database: {
        ...libsqlManifest.database,
        executorConfig: {
          url: stageSecrets.TURSO_DATABASE_URL,
          authTokenEnv: "TURSO_AUTH_TOKEN",
        },
      },
    })
    expect(JSON.parse(await readFile(manifestPath, "utf-8"))).toEqual(
      libsqlManifest
    )
    expect(calls.map(call => call.env)).toEqual([
      { TURSO_AUTH_TOKEN: "token-123" },
      { TURSO_AUTH_TOKEN: "token-123" },
    ])
    expect(calls[1]!.args).toContain("fp-turso")
  })

  test("rejects a D1 build manifest", async () => {
    const manifestPath = await writeManifest({
      database: {
        executorEntrypoint: "@emdash-cms/cloudflare/internal/db/d1-migrations",
        executorConfig: { binding: "DB" },
      },
    })
    const { calls, deps } = stageDeps([])

    await expect(
      migrateStage(
        {
          siteDir: "/repo/websites/pedrohenridesign",
          manifestPath,
          secrets: stageSecrets,
        },
        deps
      )
    ).rejects.toThrow("is not a libSQL build manifest")
    expect(calls).toEqual([])
  })

  test("requires both Turso secrets", async () => {
    const manifestPath = await writeManifest(libsqlManifest)
    const { calls, deps } = stageDeps([])

    await expect(
      migrateStage(
        {
          siteDir: "/repo/websites/pedrohenridesign",
          manifestPath,
          secrets: { TURSO_DATABASE_URL: stageSecrets.TURSO_DATABASE_URL },
        },
        deps
      )
    ).rejects.toThrow("TURSO_AUTH_TOKEN")
    expect(calls).toEqual([])
  })
})

describe("setupPreview", () => {
  const seedJson = JSON.stringify({
    defaultLocale: "pt-BR",
    settings: { title: "Pedro", tagline: "Design" },
    content: { pages: [{ slug: "inicio", seo: { title: "Inicio" } }] },
  })
  const preview = {
    siteDir: "/repo/websites/pedrohenridesign",
    url: "https://pr-42-pedrohenridesign.account.workers.dev",
    databaseId: "db-42",
    bucketName: "pedrohenridesign-pr-42-media",
    accessClientId: "client-id",
    accessClientSecret: "client-secret",
  }

  const setupDeps = (responses: Response[]) => {
    const requests: { url: string; init: RequestInit }[] = []
    const dbCalls: { sql: string; params: unknown[] }[] = []
    const { deps } = createVersionDeps()
    const seedDb: SeedDb = {
      get: async <T>(sql: string) => {
        dbCalls.push({ sql, params: [] })
        return (
          sql.includes('"ec_pages"') ? { id: "content-1" } : undefined
        ) as T | undefined
      },
      all: async () => [],
      run: async (sql, params) => {
        dbCalls.push({ sql, params })
        return { changes: 1 }
      },
    }
    const setup: SetupDeps = {
      ...deps,
      files: { ...nodeFiles, read: async () => seedJson },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} })
        return responses.shift()!
      }) as unknown as typeof fetch,
      seedDb: () => seedDb,
      putMedia: () => async () => {},
    }
    return { deps: setup, requests, dbCalls }
  }

  const json = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status })

  test("posts setup until the seed completes, then writes the extensions without relabeling bylines", async () => {
    const { deps, requests, dbCalls } = setupDeps([
      json({ success: true, data: { seedComplete: false } }),
      json({ success: true, data: { seedComplete: true } }),
    ])

    expect(await setupPreview(preview, deps)).toBe("configured")

    expect(requests).toHaveLength(2)

    for (const { url, init } of requests) {
      expect(url).toBe(`${preview.url}/_emdash/api/setup`)
      expect(init.headers).toMatchObject({
        "X-EmDash-Request": "1",
        "CF-Access-Client-Id": "client-id",
        "CF-Access-Client-Secret": "client-secret",
      })
      expect(JSON.parse(`${init.body}`)).toEqual({
        title: "Pedro",
        tagline: "Design",
        includeContent: true,
      })
    }

    expect(
      dbCalls.filter(call => call.sql.startsWith("INSERT INTO _emdash_seo"))
    ).toHaveLength(1)
    expect(
      dbCalls.find(call => call.sql.includes("UPDATE _emdash_bylines"))
    ).toBeUndefined()
  })

  test("on 409 retry, exits core setup loop but still runs extensions", async () => {
    const { deps, requests, dbCalls } = setupDeps([
      json({ success: true, data: { seedComplete: false } }),
      json({ success: true, data: { seedComplete: false } }),
      json({ error: { code: "ALREADY_CONFIGURED" } }, 409),
    ])

    expect(await setupPreview(preview, deps)).toBe("already-configured")

    // Only the requests before 409 should be made
    expect(requests).toHaveLength(3)

    // All requests should be to setup endpoint
    for (let i = 0; i < 3; i++)
      expect(requests[i]!.url).toBe(`${preview.url}/_emdash/api/setup`)

    // Extensions should have been called even though 409 was encountered
    expect(
      dbCalls.filter(call => call.sql.startsWith("INSERT INTO _emdash_seo"))
    ).toHaveLength(1)
    expect(
      dbCalls.find(call => call.sql.includes("UPDATE _emdash_bylines"))
    ).toBeUndefined()
  })

  test("fails with the status when setup errors", async () => {
    const { deps, dbCalls } = setupDeps([new Response("boom", { status: 500 })])

    await expect(setupPreview(preview, deps)).rejects.toThrow(
      "Preview setup failed (500): boom"
    )
    expect(dbCalls).toEqual([])
  })

  test("stops when Access redirects to login instead of accepting the token", async () => {
    const { deps, dbCalls } = setupDeps([
      new Response(null, {
        status: 302,
        headers: { location: "https://team.cloudflareaccess.com/login" },
      }),
    ])

    await expect(setupPreview(preview, deps)).rejects.toThrow(
      "Access did not accept the service token"
    )
    expect(dbCalls).toEqual([])
  })

  test("gives up when the seed never completes", async () => {
    const { deps, requests, dbCalls } = setupDeps(
      Array.from({ length: 25 }, () =>
        json({ success: true, data: { seedComplete: false } })
      )
    )

    await expect(setupPreview(preview, deps)).rejects.toThrow(
      "did not finish seeding after 20 requests"
    )
    expect(requests).toHaveLength(20)
    expect(dbCalls).toEqual([])
  })

  test("409 resumes failed media extensions without replacing editor data", async () => {
    const coreSeed = {
      version: "1",
      meta: { name: "issue197-setup" },
      defaultLocale: "en",
      settings: { title: "Pedro" },
      collections: [
        {
          slug: "posts",
          label: "Posts",
          labelSingular: "Post",
          fields: [{ slug: "title", label: "Title", type: "string" }],
        },
      ],
      content: {
        posts: [
          {
            id: "post",
            slug: "hello",
            status: "published",
            data: { title: "Baseline" },
          },
        ],
      },
      bylines: [{ id: "author", slug: "author", displayName: "Author" }],
    }
    const fixture = await createEmDashTestDb({
      ...coreSeed,
      content: {},
      bylines: [],
    })
    const sqlite = new Database(fixture.databasePath)
    const seedDb: SeedDb = {
      get: async <T>(sql: string, params: unknown[]) =>
        (sqlite
          .query(sql)
          .get(...(params as SQLQueryBindings[])) as T | null) ?? undefined,
      all: async <T>(sql: string, params: unknown[]) =>
        sqlite.query(sql).all(...(params as SQLQueryBindings[])) as T[],
      run: async (sql, params) =>
        sqlite.query(sql).run(...(params as SQLQueryBindings[])),
    }
    let mediaAvailable = false
    let coreSeeds = 0
    let setupRequests = 0
    let failedDownloads = 0
    const uploaded: Uint8Array[] = []
    const requestHeaders: Headers[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async request => {
        const path = new URL(request.url).pathname
        if (path !== "/_emdash/api/setup") {
          if (path === "/pending.svg" && !mediaAvailable) {
            failedDownloads++
            return new Response("unavailable", { status: 503 })
          }
          return new Response(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
            {
              headers: { "content-type": "image/svg+xml" },
            }
          )
        }
        setupRequests++
        requestHeaders.push(request.headers)
        if (coreSeeds)
          return json({ error: { code: "ALREADY_CONFIGURED" } }, 409)
        await seedEmDashDb(fixture, coreSeed)
        coreSeeds++
        for (const [key, mediaPath] of [
          ["logo", "/ready.svg"],
          ["favicon", "/pending.svg"],
        ]) {
          sqlite.query("INSERT INTO options (name, value) VALUES (?, ?)").run(
            `site:${key}`,
            JSON.stringify({
              $media: { url: new URL(mediaPath, request.url).href },
            })
          )
        }
        return json({ data: { seedComplete: true } })
      },
    })
    const extensionSeed = {
      ...coreSeed,
      settings: {
        ...coreSeed.settings,
        logo: { $media: { url: new URL("/ready.svg", server.url).href } },
        favicon: { $media: { url: new URL("/pending.svg", server.url).href } },
      },
      content: { posts: [{ slug: "hello", seo: { title: "Baseline SEO" } }] },
      bylineFields: [
        { slug: "role", label: "Role", type: "string", translatable: true },
      ],
      bylines: [{ slug: "author", customFields: { role: "Baseline role" } }],
    }
    const { deps: base } = createVersionDeps()
    const deps: SetupDeps = {
      ...base,
      files: { ...nodeFiles, read: async () => JSON.stringify(extensionSeed) },
      fetch,
      seedDb: () => seedDb,
      putMedia: () => async (_key, body) => {
        uploaded.push(body)
      },
    }
    const setupTarget = { ...preview, url: server.url.origin }
    try {
      expect(await setupPreview(setupTarget, deps)).toBe("configured")
      expect(failedDownloads).toBe(1)
      expect(uploaded).toHaveLength(1)

      const pendingFavicon = sqlite
        .query<{ value: string }, []>(
          "SELECT value FROM options WHERE name = 'site:favicon'"
        )
        .get()

      expect(JSON.parse(pendingFavicon?.value ?? "null")).toHaveProperty(
        "$media"
      )
      expect(sqlite.query("SELECT * FROM _emdash_seo").all()).toHaveLength(1)
      expect(
        sqlite.query("SELECT * FROM _emdash_byline_field_values").all()
      ).toHaveLength(1)

      sqlite
        .query(
          "UPDATE ec_posts SET title = 'Editor title' WHERE slug = 'hello'"
        )
        .run()
      sqlite
        .query(
          "UPDATE options SET value = ?, revision = 'editor-revision' WHERE name = 'site:logo'"
        )
        .run('{"mediaId":"editor-logo","alt":"Editor logo"}')
      sqlite.query("UPDATE _emdash_seo SET seo_title = 'Editor SEO'").run()
      sqlite
        .query(
          "UPDATE _emdash_byline_field_values SET value = ?, updated_at = 'editor-date'"
        )
        .run('"Editor role"')
      sqlite
        .query(
          "INSERT INTO _emdash_bylines (id, slug, display_name, locale, translation_group) SELECT 'translated-author', slug, 'Autor', 'pt-BR', translation_group FROM _emdash_bylines WHERE slug = 'author' AND locale = 'en'"
        )
        .run()
      sqlite
        .query(
          "INSERT INTO _emdash_byline_field_values (byline_id, field_id, value) SELECT 'translated-author', id, ? FROM _emdash_byline_fields WHERE slug = 'role'"
        )
        .run('"Edited translated role"')
      const snapshot = () =>
        JSON.stringify([
          sqlite.query("SELECT * FROM ec_posts ORDER BY id").all(),
          sqlite.query("SELECT * FROM options WHERE name = 'site:logo'").all(),
          sqlite.query("SELECT * FROM _emdash_seo ORDER BY content_id").all(),
          sqlite.query("SELECT * FROM _emdash_bylines ORDER BY id").all(),
          sqlite
            .query(
              "SELECT * FROM _emdash_byline_field_values ORDER BY byline_id, field_id"
            )
            .all(),
        ])
      const edited = snapshot()
      mediaAvailable = true

      expect(await setupPreview(setupTarget, deps)).toBe("already-configured")
      expect(snapshot()).toBe(edited)
      expect(coreSeeds).toBe(1)
      expect(setupRequests).toBe(2)
      expect(failedDownloads).toBe(1)
      expect(uploaded).toHaveLength(2)

      const resolvedFavicon = sqlite
        .query<{ value: string }, []>(
          "SELECT value FROM options WHERE name = 'site:favicon'"
        )
        .get()
      const favicon = JSON.parse(resolvedFavicon?.value ?? "null")

      expect(favicon.mediaId).toBeString()
      expect(favicon).not.toHaveProperty("$media")
      expect(
        sqlite.query("SELECT id FROM media WHERE id = ?").get(favicon.mediaId)
      ).not.toBeNull()

      for (const headers of requestHeaders) {
        expect(headers.get("cf-access-client-id")).toBe("client-id")
        expect(headers.get("cf-access-client-secret")).toBe("client-secret")
      }
    } finally {
      await server.stop(true)
      sqlite.close()
      await fixture.cleanup()
    }
  }, 30_000)
})

describe("resolvePreviewUrl", () => {
  test("reads the first Preview URL from cf previews deploy output", () => {
    expect(resolvePreviewUrl(previewJson("https://pr-7-x.workers.dev"))).toBe(
      "https://pr-7-x.workers.dev"
    )
  })

  test("rejects output that is not Preview JSON or has no URL", () => {
    expect(() => resolvePreviewUrl("Uploaded transportugal")).toThrow(
      "cf previews deploy output"
    )
    expect(() =>
      resolvePreviewUrl(JSON.stringify({ preview_urls: [] }))
    ).toThrow("cf previews deploy output")
  })
})

describe("readWorkerName", () => {
  const siteWith = async (config: string) => {
    const siteDir = await mkdtemp(join(tmpdir(), "site-config-"))
    await writeFile(join(siteDir, "cloudflare.config.ts"), config)
    return siteDir
  }

  test("reads the name of a plain config", async () => {
    const siteDir = await siteWith(
      'export default { worker: { name: "plain-site" } }'
    )

    expect(await readWorkerName(siteDir)).toBe("plain-site")
  })

  test("evaluates a function config the way a production build does", async () => {
    const siteDir = await siteWith(
      'export default (ctx) => ({ worker: { name: ctx.isPreview ? "preview" : ctx.mode } })'
    )

    expect(await readWorkerName(siteDir)).toBe("production")
  })

  test("awaits a config that is a promise", async () => {
    const siteDir = await siteWith(
      'export default async () => ({ worker: { name: "late-site" } })'
    )

    expect(await readWorkerName(siteDir)).toBe("late-site")
  })

  // deployPreview and CUSTOM_DOMAINS special-case these Workers by name.
  test.each(["pedrohenridesign", "brunabraz", "kapitaldosdoces"])(
    "%s keeps the Worker name the deploy flow expects",
    async site => {
      expect(
        await readWorkerName(join(import.meta.dir, "../websites", site))
      ).toBe(site)
    }
  )
})

describe("readStagingHostname", () => {
  const siteWith = async (config: string) => {
    const siteDir = await mkdtemp(join(tmpdir(), "site-config-"))
    await writeFile(join(siteDir, "cloudflare.config.ts"), config)
    return siteDir
  }

  test("reads the hostname the site declares", async () => {
    const siteDir = await siteWith(`
      const config = () => ({ worker: { name: "x" } })
      export default Object.assign(config, { stagingHostname: "beta.x.com.br" })
    `)

    expect(await readStagingHostname(siteDir)).toBe("beta.x.com.br")
  })

  test("a site still on workers.dev has no staging host", async () => {
    const siteDir = await siteWith(
      'export default () => ({ worker: { name: "x", workersDev: true } })'
    )

    expect(await readStagingHostname(siteDir)).toBeUndefined()
  })

  test("fails for a site that declares none, so it is not left open", async () => {
    const siteDir = await siteWith(
      'export default () => ({ worker: { name: "x", workersDev: false } })'
    )

    await expect(readStagingHostname(siteDir)).rejects.toThrow(
      "declares no stagingHostname"
    )
  })

  test.each([
    "bellypao",
    "brunabraz",
    "clinicamauricioaraujo",
    "gruice",
    "pedrohenridesign",
    "transportugal",
    "vandallabs",
  ])("%s declares beta.%s.com.br", async site => {
    expect(
      await readStagingHostname(join(import.meta.dir, "../websites", site))
    ).toBe(`beta.${site}.com.br`)
  })
})

const VERSION_ID = "1f2e3d4c-5b6a-4789-8abc-def012345678"

const createArtifact = async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), "website-output-"))
  const output = join(artifactDir, ".cloudflare/output/v1")
  const worker = join(output, "workers/default")
  await mkdir(join(worker, "bundle"), { recursive: true })
  await mkdir(join(worker, "assets"), { recursive: true })
  await writeFile(join(output, "config.json"), "{}")
  await writeFile(
    join(worker, "worker.config.json"),
    JSON.stringify(buildOutputConfig)
  )
  await writeFile(join(worker, "bundle/entry.mjs"), "export default {}")
  await writeFile(join(worker, "assets/.assetsignore"), "_worker.js")
  return artifactDir
}

// The default Worker's config in the Build Output copy a cf command runs in.
const stagedConfig = async ({ cwd }: { cwd: string }) =>
  JSON.parse(await readFile(join(cwd, WORKER_CONFIG), "utf-8"))

// What cf appends to WRANGLER_OUTPUT_FILE_PATH once it uploads or deploys.
const outputEntry = (worker: string, type = "version-upload") =>
  `${JSON.stringify({ type, version: 1, worker_name: worker, version_id: VERSION_ID })}\n`

const createVersionDeps = (
  output: (worker: string) => string = outputEntry,
  failWith: (
    args: string[]
  ) => { stderr: string; exitCode: number } | undefined = () => undefined
) => {
  const calls: string[][] = []
  const execOptions: {
    cwd: string
    env?: Record<string, string> | undefined
  }[] = []
  const deps: DeployDeps = {
    exec: async (args, options) => {
      calls.push(args)
      execOptions.push(options)

      const failure = failWith(args)
      if (failure) return { stdout: "", ...failure }

      const outputPath = options.env?.["WRANGLER_OUTPUT_FILE_PATH"]
      // cf names the result after the Worker config in its working directory.
      if (outputPath)
        await writeFile(outputPath, output((await stagedConfig(options)).name))

      return { stdout: "", exitCode: 0 }
    },
    kv: {
      findOrCreate: async title => ({ id: `id-of-${title}`, created: false }),
      deleteByTitle: async () => false,
    },
    d1: {
      findOrCreate: async () => {
        throw new Error("Version must not provision D1")
      },
      deleteByName: async () => {
        throw new Error("Version must not delete D1")
      },
    },
    r2: {
      findOrCreate: async () => {
        throw new Error("Version must not provision R2")
      },
      deleteByName: async () => {
        throw new Error("Version must not delete R2")
      },
    },
    files: nodeFiles,
  }
  return { calls, deps, execOptions }
}

describe("versionUpload", () => {
  test.each(["pedrohenridesign", "brunabraz", "kapitaldosdoces"])(
    "%s stages share unchanged standard artifact without preview bindings",
    async worker => {
      const artifactDir = await createArtifact()
      const before = await digestDirectory(artifactDir)
      for (const stage of ["staging", "production"]) {
        const { deps, execOptions } = createVersionDeps()
        await versionUpload(
          {
            siteDir: `/repo/websites/${worker}`,
            worker,
            artifactDir,
            vars: { STAGE: stage },
          },
          deps
        )
        const config = await stagedConfig(execOptions[0]!)

        expect(config.name).toBe(worker)
        expect(config.env).toEqual({
          ...buildOutputConfig.env,
          STAGE: { type: "text", value: stage },
          SESSION: { type: "kv", id: `id-of-${worker}` },
        })
        expect(await digestDirectory(artifactDir)).toBe(before)

        await versionDeploy(
          {
            siteDir: `/repo/websites/${worker}`,
            worker,
            versionId: VERSION_ID,
          },
          deps
        )

        expect(await digestDirectory(artifactDir)).toBe(before)
      }
    }
  )

  test("uploads a Version of the given Worker from a configured copy and never deploys it", async () => {
    const artifactDir = await createArtifact()
    const before = await digestDirectory(artifactDir)
    const { calls, deps, execOptions } = createVersionDeps()
    const vars = { IMAGES_BASE_URL: "https://images.example.invalid" }

    const result = await versionUpload(
      {
        siteDir: "/repo/websites/transportugal",
        worker: "transportugal-staging",
        artifactDir,
        vars,
      },
      deps
    )

    expect(result).toEqual({ versionId: VERSION_ID })
    expect(calls).toEqual([
      ["cf", "workers", "versions", "create", "--prebuilt"],
    ])

    const [options] = execOptions as [(typeof execOptions)[number]]

    expect(options.cwd.startsWith(artifactDir)).toBe(false)
    expect(await stagedConfig(options)).toEqual({
      ...buildOutputConfig,
      name: "transportugal-staging",
      env: {
        ...buildOutputConfig.env,
        IMAGES_BASE_URL: { type: "text", value: vars.IMAGES_BASE_URL },
        SESSION: { type: "kv", id: "id-of-transportugal-staging" },
      },
    })
    expect(await digestDirectory(artifactDir)).toBe(before)
  })

  test("uploads production from the same artifact with production vars", async () => {
    const artifactDir = await createArtifact()
    const before = await digestDirectory(artifactDir)
    const production = createVersionDeps()

    const result = await versionUpload(
      {
        siteDir: "/repo/websites/transportugal",
        worker: "transportugal",
        artifactDir,
        vars: { STAGE_FLAG: "production" },
      },
      production.deps
    )

    expect(result).toEqual({ versionId: VERSION_ID })
    expect(await stagedConfig(production.execOptions[0]!)).toMatchObject({
      name: "transportugal",
      env: { STAGE_FLAG: { type: "text", value: "production" } },
    })
    expect(await digestDirectory(artifactDir)).toBe(before)
    expect(production.calls[0]?.slice(0, 2)).not.toEqual(["cf", "deploy"])
  })

  test("keeps the build's workers.dev and preview URL settings for every Stage", async () => {
    const artifactDir = await createArtifact()

    for (const worker of ["transportugal-staging", "transportugal"]) {
      const { deps, execOptions } = createVersionDeps()

      await versionUpload(
        {
          siteDir: "/repo/websites/transportugal",
          worker,
          artifactDir,
          vars: {},
        },
        deps
      )

      expect(await stagedConfig(execOptions[0]!)).toMatchObject({
        workersDev: false,
        previewUrls: false,
      })
    }
  })

  test("staging uploads to <worker>-staging, production to <worker>", () => {
    expect(stageWorkerName("pedrohenridesign", "staging")).toBe(
      "pedrohenridesign-staging"
    )
    expect(stageWorkerName("pedrohenridesign", "production")).toBe(
      "pedrohenridesign"
    )
  })

  const upload = async (deps: DeployDeps, artifactDir?: string) =>
    versionUpload(
      {
        siteDir: "/repo/websites/bellypao",
        worker: "bellypao",
        artifactDir: artifactDir ?? (await createArtifact()),
        vars: {},
      },
      deps
    )

  test.each([
    ["nothing", "", "no Version of"],
    [
      "a Version of another Worker",
      outputEntry("someone-else"),
      "someone-else",
    ],
    [
      "an upload without a Version ID",
      `${JSON.stringify({ type: "version-upload", worker_name: "bellypao" })}\n`,
      "no Worker Version ID",
    ],
    [
      "a Version ID that is not a UUID",
      `${JSON.stringify({ type: "version-upload", worker_name: "bellypao", version_id: "latest" })}\n`,
      "no Worker Version ID",
    ],
  ])("fails when cf reports %s", async (_case, output, message) => {
    const { deps } = createVersionDeps(() => output)

    await expect(upload(deps)).rejects.toThrow(message)
  })

  test("reads the Version from the last upload line, past cf's other output", async () => {
    const session = JSON.stringify({ type: "wrangler-session", version: 1 })
    const { deps } = createVersionDeps(
      worker => `${session}\n${outputEntry(worker)}`
    )

    expect(await upload(deps)).toEqual({ versionId: VERSION_ID })
  })

  test("creates a missing Worker with deploy, then continues with its Version", async () => {
    const { calls, deps, execOptions } = createVersionDeps(
      worker => outputEntry(worker, "deploy"),
      args =>
        args[1] === "workers"
          ? {
              stderr:
                "You cannot upload a new version of a Worker that does not yet exist.",
              exitCode: 1,
            }
          : undefined
    )

    expect(await upload(deps)).toEqual({ versionId: VERSION_ID })
    expect(calls).toEqual([
      ["cf", "workers", "versions", "create", "--prebuilt"],
      ["cf", "deploy", "--prebuilt"],
    ])
    expect(execOptions[1]).toEqual(execOptions[0])
  })

  test("does not deploy when the upload fails for another reason", async () => {
    const { calls, deps } = createVersionDeps(outputEntry, () => ({
      stderr: "Authentication error",
      exitCode: 1,
    }))

    await expect(upload(deps)).rejects.toThrow("cf failed")
    expect(calls).toHaveLength(1)
  })

  test("explains a strict abort instead of deploying over the conflict", async () => {
    const { calls, deps } = createVersionDeps(outputEntry, () => ({
      stderr:
        "Aborting the upload operation because of conflicts. To override and upload anyway, remove the `--strict` flag",
      exitCode: 1,
    }))

    await expect(upload(deps)).rejects.toThrow("conflicts with this upload")
    expect(calls).toHaveLength(1)
  })

  test("refuses a Build Output without a SESSION KV binding before cf can provision one", async () => {
    const artifactDir = await createArtifact()
    await writeFile(
      join(artifactDir, WORKER_CONFIG),
      JSON.stringify({
        ...buildOutputConfig,
        env: { ASSETS: { type: "assets" } },
      })
    )
    const { calls, deps } = createVersionDeps()

    await expect(upload(deps, artifactDir)).rejects.toThrow(
      "no SESSION KV binding"
    )
    expect(calls).toEqual([])
  })
})

describe("versionDeploy", () => {
  test("promotes exactly the uploaded Version to all traffic", async () => {
    const { calls, deps } = createVersionDeps()

    await versionDeploy(
      {
        siteDir: "/repo/websites/transportugal",
        worker: "transportugal",
        versionId: VERSION_ID,
      },
      deps
    )

    expect(calls).toEqual([
      [
        "cf",
        "workers",
        "deployments",
        "create",
        "--worker",
        "transportugal",
        "--strategy",
        "percentage",
        "--versions",
        JSON.stringify([{ version_id: VERSION_ID, percentage: 100 }]),
      ],
    ])
  })

  const versionDeployWith = (
    results: { exitCode: number; stdout: string }[]
  ) => {
    const calls: string[][] = []
    const { deps } = createVersionDeps()
    deps.exec = async args => {
      calls.push(args)
      return results[Math.min(calls.length, results.length) - 1]!
    }
    const run = () =>
      versionDeploy(
        {
          siteDir: "/repo/websites/transportugal",
          worker: "transportugal",
          versionId: VERSION_ID,
          retryDelayMs: 0,
        },
        deps
      )
    return { calls, run }
  }
  const notVisible = {
    exitCode: 1,
    stdout: "The requested Worker version could not be found [code: 100146]",
  }

  test("retries while the new Version is not yet visible", async () => {
    const { calls, run } = versionDeployWith([
      notVisible,
      notVisible,
      { exitCode: 0, stdout: "" },
    ])
    await run()

    expect(calls).toHaveLength(3)
  })

  test("gives up after five attempts and reports the output", async () => {
    const { calls, run } = versionDeployWith([notVisible])

    await expect(run()).rejects.toThrow("100146")
    expect(calls).toHaveLength(5)
  })

  test("does not retry other cf failures", async () => {
    const { calls, run } = versionDeployWith([
      { exitCode: 1, stdout: "Authentication error [code: 10000]" },
    ])

    await expect(run()).rejects.toThrow("10000")
    expect(calls).toHaveLength(1)
  })

  test("rejects anything but a Version UUID before calling cf", async () => {
    const { calls, deps } = createVersionDeps()

    await expect(
      versionDeploy(
        {
          siteDir: "/repo/websites/transportugal",
          worker: "transportugal",
          versionId: "latest",
        },
        deps
      )
    ).rejects.toThrow("Worker Version ID")
    expect(calls).toEqual([])
  })
})

describe("digestDirectory", () => {
  test("changes when a file's content or path changes, including hidden files", async () => {
    const first = await createArtifact()
    const second = await createArtifact()

    expect(await digestDirectory(first)).toBe(await digestDirectory(second))

    const assets = ".cloudflare/output/v1/workers/default/assets"
    await writeFile(join(second, assets, ".assetsignore"), "_routes.json")

    expect(await digestDirectory(second)).not.toBe(await digestDirectory(first))

    const third = await createArtifact()
    await writeFile(join(third, assets, "extra.txt"), "")

    expect(await digestDirectory(third)).not.toBe(await digestDirectory(first))
  })
})

const completeSecrets = Object.fromEntries(
  [
    "TURSO_DATABASE_URL",
    "TURSO_AUTH_TOKEN",
    "S3_ENDPOINT",
    "S3_BUCKET",
    "S3_PUBLIC_URL",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "EMDASH_ENCRYPTION_KEY",
  ].map(key => [key, `value-of-${key}`])
)

const dotenv = (secrets: Record<string, string>) =>
  Object.entries(secrets)
    .map(([key, value]) => `${key}='${value}'`)
    .join("\n")

describe("parseStageSecrets", () => {
  test("returns every key under the site path except the preview-only audience", () => {
    expect(
      parseStageSecrets(
        "pedrohenridesign",
        "production",
        dotenv({ ...completeSecrets, CF_ACCESS_AUDIENCE: "aud" })
      )
    ).toEqual(completeSecrets)
  })

  test("reads unquoted and double-quoted values", () => {
    expect(
      parseStageSecrets(
        "bellypao",
        "staging",
        'S3_PUBLIC_URL=https://a.example.com/b\nX="y"'
      )
    ).toEqual({ S3_PUBLIC_URL: "https://a.example.com/b", X: "y" })
  })

  test("rejects an empty key, naming it but never a value", () => {
    expect(() =>
      parseStageSecrets(
        "pedrohenridesign",
        "production",
        dotenv({ ...completeSecrets, S3_BUCKET: "", TURSO_AUTH_TOKEN: "" })
      )
    ).toThrow("missing or empty: TURSO_AUTH_TOKEN, S3_BUCKET.")
  })

  test("an EmDash site requires its database, bucket and encryption key", () => {
    const { TURSO_AUTH_TOKEN: _token, ...incomplete } = completeSecrets

    expect(() =>
      parseStageSecrets("brunabraz", "staging", dotenv(incomplete))
    ).toThrow(
      "Infisical staging secrets are missing or empty: TURSO_AUTH_TOKEN."
    )
  })

  test("CMS sites derive S3_PUBLIC_URL from endpoint and bucket when absent", () => {
    const { S3_PUBLIC_URL: _publicUrl, ...missingPublicUrl } = completeSecrets
    const result = parseStageSecrets(
      "brunabraz",
      "staging",
      dotenv(missingPublicUrl)
    )

    expect(result).toEqual({
      ...missingPublicUrl,
      S3_PUBLIC_URL: `${missingPublicUrl.S3_ENDPOINT}/${missingPublicUrl.S3_BUCKET}`,
    })
  })

  test("CMS sites reject explicitly empty S3_PUBLIC_URL to prevent stale-value inheritance", () => {
    expect(() =>
      parseStageSecrets(
        "brunabraz",
        "staging",
        dotenv({ ...completeSecrets, S3_PUBLIC_URL: "" })
      )
    ).toThrow("missing or empty: S3_PUBLIC_URL.")
  })

  test("non-CMS sites have no required keys", () => {
    const result = parseStageSecrets("bellypao", "staging", "")

    expect(result).toEqual({})
  })
})

describe.each(["staging", "production"])("check-secrets CLI: %s", stage => {
  const { S3_PUBLIC_URL: _publicUrl, ...missingPublicUrl } = completeSecrets
  const cases = [
    {
      name: "empty key",
      key: "S3_BUCKET",
      secrets: { ...completeSecrets, S3_BUCKET: "" },
      valid: false,
    },
    {
      name: "missing public URL (derives from endpoint/bucket)",
      secrets: missingPublicUrl,
      valid: true,
    },
    {
      name: "empty public URL (prevents stale-value inheritance)",
      key: "S3_PUBLIC_URL",
      secrets: { ...completeSecrets, S3_PUBLIC_URL: "" },
      valid: false,
    },
    { name: "complete secrets", secrets: completeSecrets, valid: true },
  ]

  describe.each([false, true])("GITHUB_ACTIONS=%s", githubActions => {
    test.each(cases)(
      "$name",
      async ({ secrets, valid, key: missingSecretKey }) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...secrets,
          NO_COLOR: "1",
        }
        const secretsFile = join(
          await mkdtemp(join(tmpdir(), "site-secrets-")),
          "secrets.env"
        )
        await writeFile(secretsFile, dotenv(secrets))
        env.SITE_SECRETS_FILE = secretsFile
        delete env.GITHUB_ACTIONS
        delete env.GITHUB_OUTPUT
        delete env.GITHUB_STEP_SUMMARY
        if (githubActions) env.GITHUB_ACTIONS = "true"
        const child = Bun.spawn(
          [
            process.execPath,
            "scripts/deploy.ts",
            "check-secrets",
            "pedrohenridesign",
            "--stage",
            stage,
          ],
          {
            cwd: join(import.meta.dir, ".."),
            env,
            stdout: "pipe",
            stderr: "pipe",
          }
        )
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        const masks = stdout
          .split("\n")
          .filter(line => line.startsWith("::add-mask::"))
        const normalOutput =
          stdout
            .split("\n")
            .filter(line => !line.startsWith("::add-mask::"))
            .join("\n") + stderr
        const expectedSecrets =
          secrets === missingPublicUrl
            ? {
                ...secrets,
                S3_PUBLIC_URL: `${secrets.S3_ENDPOINT}/${secrets.S3_BUCKET}`,
              }
            : secrets

        expect(code).toBe(valid ? 0 : 1)
        expect(masks).toEqual(
          valid && githubActions
            ? Object.values(expectedSecrets).map(
                value => `::add-mask::${value}`
              )
            : []
        )

        for (const value of Object.values(expectedSecrets))
          if (value) expect(normalOutput).not.toContain(value)

        if (!valid) {
          expect(normalOutput).toContain(
            `Infisical ${stage} secrets are missing or empty: ${missingSecretKey}.`
          )
        }
      },
      30_000
    )
  })
})

describe("versionUpload secrets", () => {
  test("passes secrets through a file outside the artifact and the upload copy", async () => {
    const artifactDir = await createArtifact()
    const before = await digestDirectory(artifactDir)
    const { calls, deps, execOptions } = createVersionDeps()
    await versionUpload(
      {
        siteDir: "/repo/websites/pedrohenridesign",
        worker: "pedrohenridesign",
        artifactDir,
        vars: {},
        secrets: completeSecrets,
      },
      deps
    )
    const [args] = calls as [string[]]
    const secretsPath = args[args.indexOf("--secrets-file") + 1]!
    const [options] = execOptions as [(typeof execOptions)[number]]

    expect(args.slice(0, 5)).toEqual([
      "cf",
      "workers",
      "versions",
      "create",
      "--prebuilt",
    ])
    expect(JSON.parse(await readFile(secretsPath, "utf-8"))).toEqual(
      completeSecrets
    )
    expect(secretsPath.startsWith(artifactDir)).toBe(false)
    expect(secretsPath.startsWith(options.cwd)).toBe(false)
    expect(await stagedConfig(options)).not.toHaveProperty("secrets")
    expect(await digestDirectory(artifactDir)).toBe(before)
  })

  test("sends no --secrets-file when the site has none", async () => {
    const { calls, deps } = createVersionDeps()
    await versionUpload(
      {
        siteDir: "/repo/websites/transportugal",
        worker: "transportugal",
        artifactDir: await createArtifact(),
        vars: {},
      },
      deps
    )

    expect(calls[0]).not.toContain("--secrets-file")
  })
})

describe("parseRolloutSecrets", () => {
  const databaseOnly = {
    TURSO_DATABASE_URL: "libsql://db.example.com",
    TURSO_AUTH_TOKEN: "token-1",
  }

  test("accepts the database credentials alone, where the stage upload still demands the rest", () => {
    expect(parseRolloutSecrets(dotenv(databaseOnly))).toEqual(databaseOnly)
    expect(() =>
      parseStageSecrets("brunabraz", "staging", dotenv(databaseOnly))
    ).toThrow("missing or empty: S3_ENDPOINT")
  })

  test("treats an empty value as unset and drops the preview-only audience", () => {
    expect(
      parseRolloutSecrets(
        dotenv({ ...databaseOnly, S3_BUCKET: "", CF_ACCESS_AUDIENCE: "aud" })
      )
    ).toEqual(databaseOnly)
  })
})

describe("runRollout", () => {
  const secrets = {
    TURSO_DATABASE_URL: "libsql://acme-db.turso.io",
    TURSO_AUTH_TOKEN: "tok-secret-123",
    S3_SECRET_ACCESS_KEY: "s3-secret-456",
  }
  const options = {
    site: "brunabraz",
    siteDir: "/repo/websites/brunabraz",
    stage: "staging" as const,
    secrets,
  }
  const current: CmsRolloutResult = {
    status: "current",
    applied: [],
    adopted: [],
    pending: [],
  }
  // The runner is replaced, so the dependencies it would use are never called.
  const withRunner = (
    run: RolloutDeps["rolloutStage"],
    log: (line: string) => void = () => undefined
  ): RolloutDeps => ({
    rolloutStage: run,
    loadMigrations: async () => [],
    openDatabase: async () => {
      throw new Error("the fake runner opens no database")
    },
    backup: async () => {
      throw new Error("the fake runner takes no backup")
    },
    log,
  })

  test("scrubs secret values from the runner's error and log lines and drops its cause", async () => {
    const lines: string[] = []
    const deps = withRunner(
      async (_options, runnerDeps) => {
        runnerDeps.log(`opened ${secrets.TURSO_DATABASE_URL}`)
        throw new Error(
          `dump of ${secrets.TURSO_DATABASE_URL} refused ${secrets.TURSO_AUTH_TOKEN}`,
          { cause: new Error(secrets.S3_SECRET_ACCESS_KEY) }
        )
      },
      line => lines.push(line)
    )

    const error = await runRollout(options, deps).catch(
      (thrown: unknown) => thrown
    )

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(
      "dump of [redacted] refused [redacted]"
    )
    expect((error as Error).cause).toBeUndefined()
    expect(lines).toEqual(["opened [redacted]"])
  })

  test("redacts a secret that contains another in full", async () => {
    const deps = withRunner(async () => {
      throw new Error("rejected tok-with-suffix")
    })

    await expect(
      runRollout(
        { ...options, secrets: { SHORT: "tok", LONG: "tok-with-suffix" } },
        deps
      )
    ).rejects.toThrow(/^rejected \[redacted\]$/)
  })

  test("under GitHub Actions masks every non-empty secret before the runner starts", async () => {
    const events: string[] = []
    const logged = spyOn(console, "log").mockImplementation((line: unknown) => {
      events.push(`log ${line}`)
    })
    const previous = process.env["GITHUB_ACTIONS"]
    const deps = withRunner(async () => {
      events.push("run")
      return current
    })

    try {
      process.env["GITHUB_ACTIONS"] = "true"
      await runRollout(
        { ...options, secrets: { A: "value-a", EMPTY: "", B: "value-b" } },
        deps
      )
      delete process.env["GITHUB_ACTIONS"]
      await runRollout(options, deps)
    } finally {
      logged.mockRestore()
      if (previous === undefined) delete process.env["GITHUB_ACTIONS"]
      else process.env["GITHUB_ACTIONS"] = previous
    }

    expect(events).toEqual([
      "log ::add-mask::value-a",
      "log ::add-mask::value-b",
      "run",
      "run",
    ])
  })
})

describe("rolloutSummary", () => {
  const subject = { site: "brunabraz", stage: "staging" as const }
  const lines = (result: Partial<CmsRolloutResult>) =>
    rolloutSummary(subject, {
      status: "current",
      applied: [],
      adopted: [],
      pending: [],
      ...result,
    }).join("\n")

  test("names what was applied and adopted but never the backup object", () => {
    const text = lines({
      status: "applied",
      applied: ["0001-first"],
      adopted: ["0002-second"],
      backupKey: "_cms-rollout-backups/brunabraz/staging/key.enc",
    })

    expect(text).toContain("1 applied, 1 adopted")
    expect(text).toContain("0001-first")
    expect(text).toContain("0002-second")
    expect(text).not.toContain("_cms-rollout-backups")
  })

  test("tells an uninitialized stage that every rollout waits for setup", () => {
    const text = lines({
      status: "uninitialized",
      pending: ["0001-first", "0002-second"],
    })

    expect(text).toContain("not set up")
    expect(text).toContain("Pending: 0001-first, 0002-second")
  })

  test("reports a dry run as pending without claiming any was applied", () => {
    const text = lines({ status: "pending", pending: ["0001-first"] })

    expect(text).toContain("dry run")
    expect(text).toContain("Pending: 0001-first")
    expect(text).not.toContain("Applied")
  })

  test.each(["current", "no-migrations"] as const)("%s is one line", status => {
    expect(lines({ status }).split("\n")).toHaveLength(1)
  })
})

describe("seed-content CLI", () => {
  test.each(["brunabraz", "kapitaldosdoces", "pedrohenridesign"])(
    "%s requires the selected stage's Infisical secrets before reading objects",
    async siteTarget => {
      const child = Bun.spawn(
        [
          process.execPath,
          "scripts/deploy.ts",
          "seed-content",
          siteTarget,
          "--stage",
          "staging",
          "--dry-run",
        ],
        {
          cwd: join(import.meta.dir, ".."),
          env: {
            ...process.env,
            SITE_SECRETS_FILE: join(
              tmpdir(),
              `absent-secrets-${Bun.randomUUIDv7()}`
            ),
            NO_COLOR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        }
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])

      expect(code).toBe(1)
      expect(stdout + stderr).toContain(
        "Infisical staging secrets are missing or empty:"
      )
      expect(stdout + stderr).not.toContain("Unknown")
    },
    30_000
  )
})

// Runs the real CLI in a child process, like an operator or a workflow step.
const runDeploy = async (args: string[], env: Record<string, string> = {}) => {
  const child = Bun.spawn([process.execPath, "scripts/deploy.ts", ...args], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, NO_COLOR: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { code, output: stdout + stderr }
}

describe("rollout CLI", () => {
  test.each([
    {
      name: "a preview stage",
      args: ["--site", "brunabraz", "--stage", "preview"],
      message: "Invalid values",
    },
    {
      name: "a site without CMS rollouts",
      args: ["--site", "bellypao", "--stage", "staging"],
      message: "Invalid values",
    },
    {
      name: "a path as the site",
      args: ["--site", "../brunabraz", "--stage", "staging"],
      message: "Invalid values",
    },
    {
      name: "a missing stage",
      args: ["--site", "brunabraz"],
      message: "Missing required argument: stage",
    },
    {
      name: "a missing site",
      args: ["--stage", "staging"],
      message: "Missing required argument: site",
    },
  ])(
    "rejects $name",
    async ({ args, message }) => {
      const { code, output } = await runDeploy(["rollout", ...args])

      expect(code).toBe(1)
      expect(output).toContain(message)
    },
    30_000
  )

  describe("against a local EmDash database", () => {
    const TOKEN = "turso-token-value-1"
    const BACKUP_SECRETS = {
      S3_ENDPOINT: "https://s3.example.test",
      S3_BUCKET: "bucket-value-1",
      S3_ACCESS_KEY_ID: "access-key-value-1",
      S3_SECRET_ACCESS_KEY: "s3-secret-value-1",
      EMDASH_ENCRYPTION_KEY: "encryption-key-value-1",
    }
    const dryRun = [
      "rollout",
      "--site",
      "brunabraz",
      "--stage",
      "staging",
      "--dry-run",
    ]
    const locals: { cleanup: () => Promise<void> }[] = []

    afterEach(async () => {
      for (const local of locals.splice(0)) await local.cleanup()
    })

    // A real stage: the database file, the secrets file and the step summary
    // file a workflow step has. NODE_ENV is reset because consola mutes info
    // lines under test; GITHUB_ACTIONS is cleared so no mask command echoes
    // the values this test checks for.
    const openStage = async (
      secrets: (databaseUrl: string) => Record<string, string>,
      initialized: boolean
    ) => {
      const local = await createEmDashTestDb()
      locals.push(local)
      const directory = dirname(local.databasePath)
      const secretsFile = join(directory, "secrets.env")
      const summaryFile = join(directory, "summary.md")
      await writeFile(
        secretsFile,
        Object.entries(secrets(`file:${local.databasePath}`))
          .map(([name, value]) => `${name}=${value}`)
          .join("\n")
      )
      await writeFile(summaryFile, "")
      if (initialized) {
        const db = new Database(local.databasePath)
        db.run(
          "INSERT INTO options (name, value) VALUES ('emdash:setup_complete', 'true')"
        )
        db.close()
      }

      return {
        env: {
          SITE_SECRETS_FILE: secretsFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_ACTIONS: "false",
          NODE_ENV: "production",
        },
        summary: () => readFile(summaryFile, "utf-8"),
        controlTables: () => {
          const db = new Database(local.databasePath, { readonly: true })
          try {
            return db
              .query(
                "SELECT name FROM sqlite_master WHERE name LIKE '%website_rollout%'"
              )
              .all()
          } finally {
            db.close()
          }
        },
      }
    }

    test("lists a stage that is not set up as pending with only the database keys and writes nothing", async () => {
      const stage = await openStage(
        url => ({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: TOKEN }),
        false
      )

      const { code, output } = await runDeploy(dryRun, stage.env)

      expect(code).toBe(0)
      expect(await stage.summary()).toContain("Pending: 0001-layout-expand")
      expect(output).toContain("Pending: 0001-layout-expand")
      expect(output).not.toContain(TOKEN)
      expect(stage.controlTables()).toEqual([])
    }, 30_000)

    test("reports a dry run on a set-up stage as pending work without a backup, lock or table", async () => {
      const stage = await openStage(
        url => ({
          TURSO_DATABASE_URL: url,
          TURSO_AUTH_TOKEN: TOKEN,
          ...BACKUP_SECRETS,
        }),
        true
      )

      const { code, output } = await runDeploy(dryRun, stage.env)

      expect(code).toBe(0)
      expect(await stage.summary()).toContain("Pending: 0001-layout-expand")
      expect(output).toContain("dry run")

      for (const value of [TOKEN, ...Object.values(BACKUP_SECRETS)])
        expect(output).not.toContain(value)

      expect(stage.controlTables()).toEqual([])
    }, 30_000)

    test("names the backup keys, never values, when a set-up stage has pending work but none", async () => {
      const stage = await openStage(
        url => ({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: TOKEN }),
        true
      )

      const { code, output } = await runDeploy(dryRun, stage.env)

      expect(code).toBe(1)
      expect(output).toContain(
        "Missing stage secrets: S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, EMDASH_ENCRYPTION_KEY"
      )
      expect(output).not.toContain(TOKEN)
      expect(stage.controlTables()).toEqual([])
    }, 30_000)

    test("names the database keys, never other values, when the secrets file lacks them", async () => {
      const stage = await openStage(
        () => ({ UNRELATED_SECRET: "unrelated-value-1" }),
        false
      )

      const { code, output } = await runDeploy(dryRun, stage.env)

      expect(code).toBe(1)
      expect(output).toContain(
        "Missing stage secrets: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN"
      )
      expect(output).not.toContain("unrelated-value-1")
    }, 30_000)
  })
})
