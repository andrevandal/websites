import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ContentRepository, RevisionRepository } from "emdash"
import type { Database } from "emdash"
import { sql } from "kysely"
import type { Kysely, KyselyPlugin } from "kysely"
import { loadCmsRollouts, rolloutStage } from "./cms-rollout"
import type { CmsRolloutDeps, CmsRolloutMigration } from "./cms-rollout"
import { ensureMenu } from "./cms-rollout-data"
import type { RolloutError } from "./cms-rollout-data"
import { createSeedDatabase } from "./seed-content"
import { createEmDashTestDb } from "./utils/emdash-test-db"
import type { EmDashTestDb } from "./utils/emdash-test-db"

const LOCALE = "pt-BR"
const repoRoot = resolve(import.meta.dir, "..")
const BACKUP_KEY = "_cms-rollout-backups/site/staging/test.enc"

const sha = (text: string) => createHash("sha256").update(text).digest("hex")

const fixtures: { db: Kysely<Database>; local: EmDashTestDb }[] = []
const directories: string[] = []

afterEach(async () => {
  for (const { db, local } of fixtures.splice(0)) {
    await db.destroy()
    await local.cleanup()
  }
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true })
})

type Site = {
  db: Kysely<Database>
  secrets: Record<string, string>
  local: EmDashTestDb
}

// A real isolated EmDash database. `initialized` mirrors a finished setup.
const openSite = async (seed?: object, initialized = true): Promise<Site> => {
  const local = await createEmDashTestDb(seed)
  const db = await createSeedDatabase({ url: `file:${local.databasePath}` })
  fixtures.push({ db, local })
  if (initialized) {
    await sql`INSERT INTO options (name, value) VALUES ('emdash:setup_complete', 'true')`.execute(
      db
    )
  }
  return {
    db,
    local,
    secrets: {
      TURSO_DATABASE_URL: `file:${local.databasePath}`,
      TURSO_AUTH_TOKEN: "TOKEN-VALUE-123",
      S3_ENDPOINT: "https://s3.example.test",
      S3_BUCKET: "bucket-name",
      S3_ACCESS_KEY_ID: "ACCESS-KEY-VALUE",
      S3_SECRET_ACCESS_KEY: "SECRET-KEY-VALUE",
      EMDASH_ENCRYPTION_KEY: "ENCRYPTION-KEY-VALUE",
    },
  }
}

// Marks its own execution in `options`, so a rerun adopts (returns 0).
const migration = (
  id: string,
  up?: CmsRolloutMigration["up"],
  checksum = sha(id)
): CmsRolloutMigration => ({
  id,
  checksum,
  up:
    up ??
    (async db => {
      const name = `test:${id}`
      const done = await db
        .selectFrom("options")
        .select("name")
        .where("name", "=", name)
        .executeTakeFirst()
      if (done) return 0
      await db.insertInto("options").values({ name, value: "true" }).execute()
      return 1
    }),
})

const markers = async (db: Kysely<Database>) =>
  (
    await db
      .selectFrom("options")
      .select("name")
      .where("name", "like", "test:%")
      .orderBy("name")
      .execute()
  ).map(row => row.name)

const controlTables = async (db: Kysely<Database>) =>
  (
    await sql<{
      name: string
    }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_website_%' ORDER BY name`.execute(
      db
    )
  ).rows.map(row => row.name)

const ledger = async (db: Kysely<Database>) =>
  (
    await sql<{
      migration_id: string
      status: string
      site: string
      stage: string
      checksum: string
      backup_key: string | null
      backup_checksum: string | null
      source_sha: string | null
      error: string | null
    }>`SELECT migration_id, status, site, stage, checksum, backup_key, backup_checksum, source_sha, error FROM _website_rollouts ORDER BY rowid`.execute(
      db
    )
  ).rows

const lockRows = async (db: Kysely<Database>) =>
  (
    await sql<{
      owner: string
    }>`SELECT owner FROM _website_rollout_lock`.execute(db)
  ).rows

const makeDeps = (
  migrations: CmsRolloutMigration[],
  overrides: Partial<CmsRolloutDeps> = {}
) => {
  const calls = { backup: 0, open: 0, load: 0, log: [] as string[] }
  const deps: CmsRolloutDeps = {
    loadMigrations: () => {
      calls.load += 1
      return Promise.resolve(migrations)
    },
    openDatabase: config => {
      calls.open += 1
      return createSeedDatabase(config)
    },
    backup: () => {
      calls.backup += 1
      return Promise.resolve({ key: BACKUP_KEY, checksum: sha("backup") })
    },
    log: line => calls.log.push(line),
    ...overrides,
  }
  return { deps, calls }
}

const run = (
  site: Site,
  deps: CmsRolloutDeps,
  options: {
    site?: string
    stage?: "staging" | "production"
    dryRun?: boolean
    sourceSha?: string
  } = {}
) =>
  rolloutStage(
    {
      site: options.site ?? "site",
      siteDir: "/unused",
      stage: options.stage ?? "staging",
      secrets: site.secrets,
      dryRun: options.dryRun,
      sourceSha: options.sourceSha,
    },
    deps
  )

const rejected = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error("expected the rollout to be rejected")
}

const codeOf = (error: Error) => (error as RolloutError).code

describe("rolloutStage", () => {
  test("returns no-migrations before asking for any credential", async () => {
    const { deps, calls } = makeDeps([])
    const result = await rolloutStage(
      { site: "site", siteDir: "/unused", stage: "staging", secrets: {} },
      deps
    )

    expect(result).toEqual({
      status: "no-migrations",
      applied: [],
      adopted: [],
      pending: [],
    })
    expect(calls.open).toBe(0)
    expect(calls.backup).toBe(0)
  })

  test("records the caller's source commit and rejects a malformed one", async () => {
    const site = await openSite()
    const first = makeDeps([migration("0001-a")])
    const malformed = await rejected(
      run(site, first.deps, { sourceSha: "refs/heads/main" })
    )

    expect(codeOf(malformed)).toBe("input")
    expect(first.calls.load).toBe(0)

    const commit = "ab12".repeat(10)
    await run(site, first.deps, { sourceSha: commit })
    // Nothing is guessed from the environment when the caller gives none.
    const second = makeDeps([migration("0001-a"), migration("0002-b")])
    await run(site, second.deps)

    expect((await ledger(site.db)).map(row => row.source_sha)).toEqual([
      commit,
      null,
    ])
  })

  test("validates site and stage before loading anything", async () => {
    const site = await openSite()
    const { deps, calls } = makeDeps([migration("0001-a")])
    for (const options of [
      { site: "../escape" },
      { site: "Site" },
      { stage: "preview" as never },
    ])
      expect(codeOf(await rejected(run(site, deps, options)))).toBe("input")

    expect(calls.load).toBe(0)
  })

  test("leaves an uninitialized site untouched with every migration pending", async () => {
    const site = await openSite(undefined, false)
    const { deps, calls } = makeDeps([migration("0001-a"), migration("0002-b")])

    expect(await run(site, deps)).toEqual({
      status: "uninitialized",
      applied: [],
      adopted: [],
      pending: ["0001-a", "0002-b"],
    })
    expect(calls.backup).toBe(0)
    expect(await controlTables(site.db)).toEqual([])
    expect(await markers(site.db)).toEqual([])

    // A database that never ran EmDash setup has no options table at all.
    const directory = await mkdtemp(join(tmpdir(), "rollout-empty-"))
    directories.push(directory)
    const empty = {
      ...site.secrets,
      TURSO_DATABASE_URL: `file:${join(directory, "empty.db")}`,
    }
    const result = await rolloutStage(
      { site: "site", siteDir: "/unused", stage: "staging", secrets: empty },
      deps
    )

    expect(result.status).toBe("uninitialized")
  })

  test("backs up before the first write, then applies and records history", async () => {
    const site = await openSite()
    const seenAtBackup: { tables: string[]; markers: string[] }[] = []
    const { deps, calls } = makeDeps(
      [migration("0001-a"), migration("0002-b")],
      {
        backup: async () => {
          seenAtBackup.push({
            tables: await controlTables(site.db),
            markers: await markers(site.db),
          })
          return { key: BACKUP_KEY, checksum: sha("backup") }
        },
      }
    )

    const result = await run(site, deps)

    expect(result).toEqual({
      status: "applied",
      applied: ["0001-a", "0002-b"],
      adopted: [],
      pending: [],
      backupKey: BACKUP_KEY,
    })
    // Nothing, not even a control table, existed when the backup ran.
    expect(seenAtBackup).toEqual([{ tables: [], markers: [] }])
    expect(await markers(site.db)).toEqual(["test:0001-a", "test:0002-b"])

    const rows = await ledger(site.db)

    expect(rows).toEqual([
      {
        migration_id: "0001-a",
        status: "applied",
        site: "site",
        stage: "staging",
        checksum: sha("0001-a"),
        backup_key: BACKUP_KEY,
        backup_checksum: sha("backup"),
        source_sha: null,
        error: null,
      },
      {
        migration_id: "0002-b",
        status: "applied",
        site: "site",
        stage: "staging",
        checksum: sha("0002-b"),
        backup_key: BACKUP_KEY,
        backup_checksum: sha("backup"),
        source_sha: null,
        error: null,
      },
    ])
    expect(await lockRows(site.db)).toEqual([])
    expect(calls.log.join("\n")).not.toContain("TOKEN-VALUE-123")

    // A wholly current site needs neither a backup nor backup credentials.
    const { deps: again, calls: againCalls } = makeDeps([
      migration("0001-a"),
      migration("0002-b"),
    ])
    const dbOnly = {
      ...site,
      secrets: {
        TURSO_DATABASE_URL: site.secrets["TURSO_DATABASE_URL"] ?? "",
        TURSO_AUTH_TOKEN: "TOKEN-VALUE-123",
      },
    }

    expect(await run(dbOnly, again)).toEqual({
      status: "current",
      applied: [],
      adopted: [],
      pending: [],
    })
    expect(againCalls.backup).toBe(0)
    expect(await ledger(site.db)).toHaveLength(2)
  })

  test("dry run reports pending work without any write or backup", async () => {
    const site = await openSite()
    const { deps, calls } = makeDeps([migration("0001-a")])

    expect(await run(site, deps, { dryRun: true })).toEqual({
      status: "pending",
      applied: [],
      adopted: [],
      pending: ["0001-a"],
    })
    expect(calls.backup).toBe(0)
    expect(await controlTables(site.db)).toEqual([])
    expect(await markers(site.db)).toEqual([])

    const missing = {
      ...site,
      secrets: { ...site.secrets, S3_BUCKET: "", EMDASH_ENCRYPTION_KEY: "" },
    }
    const error = await rejected(run(missing, deps, { dryRun: true }))

    expect(error.message).toBe(
      "Missing stage secrets: S3_BUCKET, EMDASH_ENCRYPTION_KEY"
    )
  })

  test("fails closed on missing credentials only when work is pending", async () => {
    const site = await openSite()
    const { deps, calls } = makeDeps([migration("0001-a")])
    const noDb = { ...site, secrets: {} }

    expect((await rejected(run(noDb, deps))).message).toBe(
      "Missing stage secrets: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN"
    )

    const noBackup = {
      ...site,
      secrets: { ...site.secrets, S3_ENDPOINT: "", S3_SECRET_ACCESS_KEY: "" },
    }

    expect((await rejected(run(noBackup, deps))).message).toBe(
      "Missing stage secrets: S3_ENDPOINT, S3_SECRET_ACCESS_KEY"
    )
    expect(calls.backup).toBe(0)
    expect(await controlTables(site.db)).toEqual([])
  })

  test("a failed backup leaves no control table and no content change", async () => {
    const site = await openSite()
    const { deps } = makeDeps([migration("0001-a")], {
      backup: () =>
        Promise.reject(
          new Error("S3 said TOKEN-VALUE-123 and SECRET-KEY-VALUE")
        ),
    })
    const error = await rejected(run(site, deps))

    expect(codeOf(error)).toBe("backup")
    expect(error.message).toContain("nothing was changed")
    expect(error.message).not.toContain("TOKEN-VALUE-123")
    expect(error.message).not.toContain("SECRET-KEY-VALUE")
    expect(error.cause).toBeUndefined()
    expect(await controlTables(site.db)).toEqual([])
    expect(await markers(site.db)).toEqual([])
  })

  test("refuses stale preflight when another rollout changed the ledger during the backup", async () => {
    const site = await openSite()
    let ran = 0
    const other = makeDeps([migration("0001-a")])
    const { deps } = makeDeps(
      [
        migration("0001-a", () => {
          ran += 1
          return Promise.resolve(1)
        }),
      ],
      {
        // A whole competing rollout lands while this run backs up.
        backup: async () => {
          await run(site, other.deps)
          return { key: BACKUP_KEY, checksum: sha("backup") }
        },
      }
    )
    const error = await rejected(run(site, deps))

    expect(codeOf(error)).toBe("ledger-changed")
    expect(error.message).toContain("fresh backup")
    expect(ran).toBe(0)
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["applied"])
    expect(await lockRows(site.db)).toEqual([])
  })

  test("records the attempt before the migration runs", async () => {
    const site = await openSite()
    let seen: { status: string; backup_key: string | null }[] = []
    const { deps } = makeDeps([
      migration("0001-a", async db => {
        seen = (
          await sql<{
            status: string
            backup_key: string | null
          }>`SELECT status, backup_key FROM _website_rollouts WHERE migration_id = '0001-a'`.execute(
            db
          )
        ).rows
        return 1
      }),
    ])
    await run(site, deps)

    expect(seen).toEqual([{ status: "running", backup_key: BACKUP_KEY }])
  })

  test("never leaks credentials from database client errors", async () => {
    const site = await openSite()
    const leaky = (_config: unknown): Promise<Kysely<Database>> =>
      Promise.reject(
        new Error(
          `cannot reach ${site.secrets["TURSO_DATABASE_URL"]} with TOKEN-VALUE-123\nsecond line`
        )
      )
    const { deps } = makeDeps([migration("0001-a")], { openDatabase: leaky })
    const error = await rejected(run(site, deps))

    expect(codeOf(error)).toBe("database")
    expect(error.message).not.toContain("TOKEN-VALUE-123")
    expect(error.message).not.toContain(site.local.databasePath)
    expect(error.message).not.toContain("second line")
    expect(error.cause).toBeUndefined()
  })

  test("rejects unknown, changed and inserted-earlier history before any CMS write", async () => {
    const site = await openSite()
    const first = makeDeps([migration("0001-a"), migration("0003-c")])
    await run(site, first.deps)
    const done = await markers(site.db)

    const unknown = makeDeps([migration("0001-a")])

    expect(codeOf(await rejected(run(site, unknown.deps)))).toBe("history")
    expect((await rejected(run(site, unknown.deps))).message).toContain(
      "0003-c"
    )

    const changed = makeDeps([
      migration("0001-a", undefined, sha("edited")),
      migration("0003-c"),
    ])

    expect((await rejected(run(site, changed.deps))).message).toContain(
      "changed after it was recorded"
    )

    let earlierRan = false
    const earlier = makeDeps([
      migration("0001-a"),
      migration("0002-b", async () => {
        earlierRan = true
        return 1
      }),
      migration("0003-c"),
    ])

    expect((await rejected(run(site, earlier.deps))).message).toContain(
      "never applied"
    )
    expect(earlierRan).toBe(false)

    for (const bad of [
      [migration("0002-b"), migration("0001-a")],
      [migration("0001-a"), migration("0001-a")],
    ]) {
      expect((await rejected(run(site, makeDeps(bad).deps))).message).toContain(
        "duplicated or out of order"
      )
    }

    for (const { calls } of [unknown, changed, earlier])
      expect(calls.backup).toBe(0)

    expect(await markers(site.db)).toEqual(done)
    expect(await ledger(site.db)).toHaveLength(2)
  })

  test("binds the database to one site and stage", async () => {
    const site = await openSite()
    const { deps, calls } = makeDeps([migration("0001-a")])
    await run(site, deps)
    const rows = await ledger(site.db)

    for (const options of [
      { stage: "production" as const },
      { site: "other-site" },
    ]) {
      const next = makeDeps([migration("0001-a"), migration("0002-b")])
      const error = await rejected(run(site, next.deps, options))

      expect(codeOf(error)).toBe("binding")
      expect(error.message).toContain("site/staging")
      expect(next.calls.backup).toBe(0)
    }

    expect(calls.backup).toBe(1)
    expect(await ledger(site.db)).toEqual(rows)
    expect(await markers(site.db)).toEqual(["test:0001-a"])
  })

  test("records a failure, stops later migrations and retries from a fresh backup", async () => {
    const site = await openSite()
    let later = 0
    let broken = true
    const migrations = () => [
      migration("0001-a"),
      migration("0002-b", async db => {
        if (broken) {
          throw new Error(
            "exploded with TOKEN-VALUE-123 near SELECT * FROM users"
          )
        }
        await db
          .insertInto("options")
          .values({ name: "test:0002-b", value: "true" })
          .execute()
        return 1
      }),
      migration("0003-c", async () => {
        later += 1
        return 1
      }),
    ]
    const { deps, calls } = makeDeps([])
    deps.loadMigrations = () => Promise.resolve(migrations())

    const error = await rejected(run(site, deps))

    expect(codeOf(error)).toBe("migration")
    expect(error.message).toContain("0002-b")
    expect(error.message).not.toContain("TOKEN-VALUE-123")
    expect(error.cause).toBeUndefined()
    expect(later).toBe(0)
    expect(
      (await ledger(site.db)).map(row => [
        row.migration_id,
        row.status,
        row.error,
      ])
    ).toEqual([
      ["0001-a", "applied", null],
      ["0002-b", "failed", "migration"],
    ])
    expect(await lockRows(site.db)).toEqual([])

    broken = false
    const result = await run(site, deps)

    expect(result.applied).toEqual(["0002-b", "0003-c"])
    expect(calls.backup).toBe(2)
    expect(later).toBe(1)
    expect(await markers(site.db)).toEqual(["test:0001-a", "test:0002-b"])
  })

  test("only releases a lock it still owns", async () => {
    const site = await openSite()
    const { deps } = makeDeps([
      migration("0001-a", async db => {
        await sql`UPDATE _website_rollout_lock SET owner = 'someone-else'`.execute(
          db
        )
        throw new Error("boom")
      }),
    ])
    await rejected(run(site, deps))

    expect(await lockRows(site.db)).toEqual([{ owner: "someone-else" }])
  })

  const lockLosses: [string, string, { owner: string }[]][] = [
    [
      "taken over by another owner",
      "UPDATE _website_rollout_lock SET owner = 'successor'",
      [{ owner: "successor" }],
    ],
    ["removed", "DELETE FROM _website_rollout_lock", []],
  ]

  test.each(lockLosses)(
    "a run whose lock was %s stops before the next migration",
    async (_name, statement, remaining) => {
      const site = await openSite()
      let next = 0
      const { deps } = makeDeps([
        migration("0001-a", async db => {
          // An operator recovers the lock while this run is still alive.
          await sql.raw(statement).execute(db)
          await db
            .insertInto("options")
            .values({ name: "test:0001-a", value: "true" })
            .execute()
          return 1
        }),
        migration("0002-b", async () => {
          next += 1
          return 1
        }),
      ])

      const error = await rejected(run(site, deps))

      expect(codeOf(error)).toBe("lock")
      expect(error.message).toContain("0002-b")
      expect(error.message).toContain("no longer holds the rollout lock")
      expect(next).toBe(0)
      expect(await markers(site.db)).toEqual(["test:0001-a"])
      // The finished migration stays recorded; the next one was never started.
      expect(
        (await ledger(site.db)).map(row => [row.migration_id, row.status])
      ).toEqual([["0001-a", "applied"]])
      expect(await lockRows(site.db)).toEqual(remaining)
    }
  )

  test("keeps the lock after a crash and adopts the finished work on retry", async () => {
    const site = await openSite()
    let armed = false
    const connectionLost: KyselyPlugin = {
      transformQuery: ({ node }) => {
        const text = JSON.stringify(node)
        if (
          armed &&
          (text.includes("_website_rollouts") ||
            text.includes("_website_rollout_lock"))
        )
          throw new Error("connection lost")
        return node
      },
      transformResult: ({ result }) => Promise.resolve(result),
    }
    const crashing = makeDeps(
      [
        migration("0001-a", async db => {
          await db
            .insertInto("options")
            .values({ name: "test:0001-a", value: "true" })
            .execute()
          armed = true
          return 1
        }),
      ],
      {
        openDatabase: async config =>
          (await createSeedDatabase(config)).withPlugin(connectionLost),
      }
    )
    const error = await rejected(run(site, crashing.deps))

    expect(error.message).toContain("lock was kept")
    expect(await markers(site.db)).toEqual(["test:0001-a"])

    const [stuck] = await lockRows(site.db)

    expect(stuck?.owner).toBeString()
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["running"])

    // The lock is never stolen, even though its owner is long gone.
    const retry = makeDeps([migration("0001-a")])
    const held = await rejected(run(site, retry.deps))

    expect(codeOf(held)).toBe("lock")
    expect(held.message).toContain(stuck?.owner ?? "")
    expect(retry.calls.backup).toBe(0)

    // Explicit recovery: the operator deletes exactly that owner.
    await sql`DELETE FROM _website_rollout_lock WHERE owner = ${stuck?.owner ?? ""}`.execute(
      site.db
    )
    const result = await run(site, retry.deps)

    expect(result).toMatchObject({
      status: "applied",
      applied: [],
      adopted: ["0001-a"],
    })
    expect((await ledger(site.db)).map(row => row.status)).toEqual([
      "abandoned",
      "adopted",
    ])
    expect(await markers(site.db)).toEqual(["test:0001-a"])
    expect(await lockRows(site.db)).toEqual([])
  })

  test("two connections racing for the same pending work run it once", async () => {
    const site = await openSite()
    let entered = 0
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    let executions = 0
    const racer = () =>
      makeDeps(
        [
          migration("0001-a", async db => {
            executions += 1
            await db
              .insertInto("options")
              .values({ name: "test:0001-a", value: "true" })
              .execute()
            return 1
          }),
        ],
        {
          // Both pass the read-only preflight before either takes the lock.
          backup: async () => {
            entered += 1
            if (entered === 2) release()
            await gate
            return { key: BACKUP_KEY, checksum: sha("backup") }
          },
        }
      ).deps

    const results = await Promise.allSettled([
      run(site, racer()),
      run(site, racer()),
    ])
    const fulfilled = results.filter(result => result.status === "fulfilled")
    const failed = results.filter(result => result.status === "rejected")

    expect(fulfilled).toHaveLength(1)
    expect(failed).toHaveLength(1)
    expect(["lock", "ledger-changed"]).toContain(
      codeOf((failed[0] as PromiseRejectedResult).reason as Error)
    )
    expect(executions).toBe(1)
    expect(await markers(site.db)).toEqual(["test:0001-a"])
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["applied"])
    expect(await lockRows(site.db)).toEqual([])
  })
})

describe("loadCmsRollouts", () => {
  const siteWith = async (files: Record<string, string>) => {
    const siteDir = await mkdtemp(join(tmpdir(), "rollout-site-"))
    directories.push(siteDir)
    const dir = join(siteDir, "seed", "migrations")
    await mkdir(dir, { recursive: true })
    for (const [name, content] of Object.entries(files))
      await writeFile(join(dir, name), content)
    return { siteDir, dir }
  }
  const up = "export const up = async () => 1\n"

  test("returns nothing without a migrations directory", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "rollout-none-"))
    directories.push(siteDir)

    expect(await loadCmsRollouts(siteDir)).toEqual([])
  })

  test("sorts by number, runs the module and checksums both files", async () => {
    const { siteDir, dir } = await siteWith({
      "0002-second.ts": up,
      "0002-second.json": "{}",
      "0001-first.ts": "export const up = async () => 7\n",
      "0001-first.json": '{"a":1}',
    })
    const loaded = await loadCmsRollouts(siteDir)

    expect(loaded.map(item => item.id)).toEqual(["0001-first", "0002-second"])
    expect(await loaded[0]?.up({} as Kysely<Database>)).toBe(7)
    expect(loaded[0]?.checksum).toMatch(/^[0-9a-f]{64}$/)

    for (const [name, content] of [
      ["0001-first.ts", "export const up = async () => 8\n"],
      ["0001-first.json", '{"a":2}'],
    ] as const) {
      const before = (await loadCmsRollouts(siteDir))[0]?.checksum
      await writeFile(join(dir, name), content)
      const edited = await loadCmsRollouts(siteDir)

      expect(edited[0]?.checksum).not.toBe(before)
      // The other migration is unaffected.
      expect(edited[1]?.checksum).toBe(loaded[1]?.checksum)
    }
  })

  test("rejects missing payloads, bad names, duplicate numbers and bad modules", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ "0001-a.ts": up }, "needs both"],
      [{ "0001-a.json": "{}" }, "needs both"],
      [
        { "0001-a.ts": up, "0001-a.json": "{}", "notes.md": "x" },
        "Unexpected entry",
      ],
      [{ "1-a.ts": up, "1-a.json": "{}" }, "Unexpected entry"],
      [{ "0001-A.ts": up, "0001-A.json": "{}" }, "Unexpected entry"],
      [
        {
          "0001-a.ts": up,
          "0001-a.json": "{}",
          "0001-b.ts": up,
          "0001-b.json": "{}",
        },
        "share the number 0001",
      ],
      [
        { "0001-a.ts": `${up}export const extra = 1\n`, "0001-a.json": "{}" },
        "only an up function",
      ],
      [
        { "0001-a.ts": "export const down = 1\n", "0001-a.json": "{}" },
        "only an up function",
      ],
    ]
    for (const [files, message] of cases) {
      const { siteDir } = await siteWith(files)

      expect((await rejected(loadCmsRollouts(siteDir))).message).toContain(
        message
      )
    }
  })
})

describe("initial site migrations", () => {
  const pedroSeed = {
    version: "1",
    meta: { name: "pedro-before-v2" },
    defaultLocale: LOCALE,
    collections: [
      {
        slug: "pages",
        label: "Pages",
        labelSingular: "Page",
        supports: ["drafts", "revisions", "preview", "seo"],
        fields: [{ slug: "title", label: "Title", type: "string" }],
      },
      {
        slug: "categories",
        label: "Categories",
        labelSingular: "Category",
        supports: ["drafts", "revisions", "preview", "seo"],
        fields: [
          { slug: "name", label: "Name", type: "string" },
          { slug: "showcase", label: "Showcase", type: "integer" },
        ],
      },
    ],
    content: {
      pages: [
        {
          id: "page-home",
          slug: "inicio",
          status: "published",
          data: { title: "Home" },
        },
      ],
      categories: [
        {
          id: "c-identity",
          slug: "identidade-visual",
          status: "published",
          data: { name: "Identidade Visual", showcase: 2 },
        },
        {
          id: "c-web",
          slug: "web-design",
          status: "published",
          data: { name: "Web Design", showcase: 1 },
        },
      ],
    },
  }

  const siteDir = (name: string) => join(repoRoot, "websites", name)

  // A long-lived connection keeps the schema it loaded before a migration
  // altered the tables, so content is read through a new connection.
  const read = async <T>(
    site: Site,
    query: (db: Kysely<Database>) => Promise<T>
  ) => {
    const db = await createSeedDatabase({
      url: site.secrets["TURSO_DATABASE_URL"] ?? "",
    })
    try {
      return await query(db)
    } finally {
      await db.destroy()
    }
  }

  const entry = (site: Site, collection: string, slug: string) =>
    read(site, async db => {
      const found = await new ContentRepository(db).findBySlug(
        collection,
        slug,
        LOCALE
      )
      if (!found) throw new Error(`missing ${collection}/${slug}`)
      return found
    })

  const revisionsOf = (site: Site, collection: string, slug: string) =>
    read(site, async db =>
      new RevisionRepository(db).findByEntry(
        collection,
        (await entry(site, collection, slug)).id
      )
    )

  const menuLabels = async (db: Kysely<Database>, name: string) =>
    (
      await db
        .selectFrom("_emdash_menu_items")
        .innerJoin(
          "_emdash_menus",
          "_emdash_menus.id",
          "_emdash_menu_items.menu_id"
        )
        .select("_emdash_menu_items.label as label")
        .where("_emdash_menus.name", "=", name)
        .orderBy("_emdash_menu_items.sort_order")
        .execute()
    ).map(row => row.label)

  const migrate = async (name: string, site: Site) => {
    const { deps, calls } = makeDeps([], {
      loadMigrations: loadCmsRollouts,
    })
    const result = await rolloutStage(
      {
        site: name,
        siteDir: siteDir(name),
        stage: "staging",
        secrets: site.secrets,
      },
      deps
    )
    return { result, calls }
  }

  const loseLedger = async (db: Kysely<Database>) => {
    await sql`DROP TABLE _website_rollouts`.execute(db)
    await sql`DROP TABLE _website_rollout_lock`.execute(db)
  }

  test("pedrohenridesign v2 expands an old database and adopts it afterwards", async () => {
    const site = await openSite(pedroSeed)
    const homeBefore = await entry(site, "pages", "inicio")

    const first = await migrate("pedrohenridesign", site)

    expect(first.result).toMatchObject({
      status: "applied",
      applied: ["0001-v2-expand"],
      adopted: [],
    })
    expect(first.calls.backup).toBe(1)

    const identity = await entry(site, "categories", "identidade-visual")
    const web = await entry(site, "categories", "web-design")

    expect(identity.data["showcase"]).toBe(1)
    expect(web.data["showcase"]).toBe(2)

    for (const category of [identity, web]) {
      expect(category.data["tagline"]).toBeString()
      expect(category.data["process"]).toHaveLength(2)
      expect(category.status).toBe("published")
      expect(category.draftRevisionId).toBeNull()
    }
    const home = await entry(site, "pages", "inicio")

    expect(home.data).toMatchObject({
      title: "Home",
      hero_title: "Design",
      nav_contact_label: "Contato",
    })
    expect(home.data["hero_words"]).toHaveLength(4)
    expect(home.publishedAt).toBe(homeBefore.publishedAt)

    const live = (await revisionsOf(site, "pages", "inicio")).find(
      revision => revision.id === home.liveRevisionId
    )

    expect(live?.data["hero_title"]).toBe("Design")
    expect(await menuLabels(site.db, "primary")).toEqual([
      "ID Visual",
      "Web Design",
    ])
    expect(await menuLabels(site.db, "social")).toEqual([
      "Instagram",
      "Behance",
      "WhatsApp",
    ])

    const target = await site.db
      .selectFrom("_emdash_menu_items")
      .select("target")
      .where("label", "=", "Instagram")
      .executeTakeFirst()

    expect(target?.target).toBe("_blank")

    // Same state, current ledger: nothing runs.
    const again = await migrate("pedrohenridesign", site)

    expect(again.result.status).toBe("current")
    expect(again.calls.backup).toBe(0)

    // Staging done by the legacy script has the state but no ledger.
    await loseLedger(site.db)
    const revisions = (await revisionsOf(site, "pages", "inicio")).length
    const adopted = await migrate("pedrohenridesign", site)

    expect(adopted.result).toMatchObject({
      status: "applied",
      applied: [],
      adopted: ["0001-v2-expand"],
    })
    expect((await revisionsOf(site, "pages", "inicio")).length).toBe(revisions)
    expect((await entry(site, "pages", "inicio")).version).toBe(home.version)
  })

  test("pedrohenridesign keeps editor showcase order, menus and copy", async () => {
    const site = await openSite(pedroSeed)
    await site.db
      .updateTable("ec_categories" as never)
      .set({ showcase: 5 } as never)
      .where("slug" as never, "=", "identidade-visual" as never)
      .execute()
    await ensureMenu(site.db, {
      name: "primary",
      label: "Editor menu",
      locale: LOCALE,
      items: [{ type: "custom", label: "Mine", url: "/mine" }],
    })

    await migrate("pedrohenridesign", site)

    // Only one category kept the old order, so neither showcase moved.
    expect(
      (await entry(site, "categories", "identidade-visual")).data["showcase"]
    ).toBe(5)
    expect(
      (await entry(site, "categories", "web-design")).data["showcase"]
    ).toBe(1)
    expect(
      (await entry(site, "categories", "web-design")).data["tagline"]
    ).toBeString()
    expect(await menuLabels(site.db, "primary")).toEqual(["Mine"])
    expect(await menuLabels(site.db, "social")).toHaveLength(3)
  })

  test("pedrohenridesign leaves showcase alone when v2 values already existed", async () => {
    const site = await openSite(pedroSeed)
    await migrate("pedrohenridesign", site)
    // Old order restored by an editor, then the ledger is lost: nothing in
    // this run adds v2 values, so the order is theirs.
    await sql`UPDATE ec_categories SET showcase = CASE slug WHEN 'identidade-visual' THEN 2 ELSE 1 END`.execute(
      site.db
    )
    await loseLedger(site.db)

    const again = await migrate("pedrohenridesign", site)

    expect(again.result).toMatchObject({
      applied: [],
      adopted: ["0001-v2-expand"],
    })
    expect(
      (await entry(site, "categories", "identidade-visual")).data["showcase"]
    ).toBe(2)
    expect(
      (await entry(site, "categories", "web-design")).data["showcase"]
    ).toBe(1)
  })

  test("pedrohenridesign fails on an initialized site that lacks a target", async () => {
    const site = await openSite({
      ...pedroSeed,
      content: { ...pedroSeed.content, pages: [] },
    })
    const { deps } = makeDeps([], { loadMigrations: loadCmsRollouts })
    const error = await rejected(
      rolloutStage(
        {
          site: "pedrohenridesign",
          siteDir: siteDir("pedrohenridesign"),
          stage: "staging",
          secrets: site.secrets,
        },
        deps
      )
    )

    expect(codeOf(error)).toBe("missing-target")
    expect(error.message).toContain("pages/inicio")
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["failed"])
    expect(await lockRows(site.db)).toEqual([])
  })

  const brunaSeed = {
    version: "1",
    meta: { name: "bruna-before-layout" },
    defaultLocale: LOCALE,
    collections: [
      {
        slug: "posts",
        label: "Posts",
        labelSingular: "Post",
        fields: [{ slug: "title", label: "Title", type: "string" }],
      },
    ],
  }

  const withBruna = async () => {
    const site = await openSite(brunaSeed)
    await site.db
      .insertInto("media")
      .values({
        id: "media-avatar",
        filename: "bruna-braz.jpg",
        mime_type: "image/jpeg",
        storage_key: "images/blog/authors/bruna-braz.jpg",
        status: "ready",
      })
      .execute()
    await site.db
      .insertInto("_emdash_bylines")
      .values({
        id: "byline-bruna",
        slug: "bruna-braz",
        display_name: "Bruna (editor)",
        translation_group: "byline-bruna",
        locale: LOCALE,
        is_guest: 0,
        bio: null,
        website_url: null,
        avatar_media_id: null,
        user_id: null,
      })
      .execute()
    return site
  }

  test("brunabraz layout fills the byline, creates the blog menu and then adopts", async () => {
    const site = await withBruna()
    const mediaBefore = await site.db.selectFrom("media").select("id").execute()

    const first = await migrate("brunabraz", site)

    expect(first.result).toMatchObject({
      applied: ["0001-layout-expand"],
      adopted: [],
    })

    const byline = await site.db
      .selectFrom("_emdash_bylines")
      .selectAll()
      .where("id", "=", "byline-bruna")
      .executeTakeFirstOrThrow()

    expect(byline).toMatchObject({
      display_name: "Bruna (editor)",
      avatar_media_id: "media-avatar",
      website_url: "https://brunabraz.com.br/aula-ingles-particular",
    })
    expect(byline.bio).toStartWith("Dou aula de inglês")

    const values = await site.db
      .selectFrom("_emdash_byline_field_values")
      .innerJoin(
        "_emdash_byline_fields",
        "_emdash_byline_fields.id",
        "_emdash_byline_field_values.field_id"
      )
      .select(["_emdash_byline_fields.slug as slug", "value"])
      .orderBy("_emdash_byline_fields.sort_order")
      .execute()

    expect(
      values.map(row => [row.slug, JSON.parse(row.value ?? "null")])
    ).toEqual([
      ["headline", "Professora de inglês e escritora deste blog"],
      ["cta_label", "Conheça minhas aulas"],
    ])
    // 5 parents with 3 + 4 + 3 + 3 + 2 children
    expect(await menuLabels(site.db, "blog")).toHaveLength(20)
    expect(await site.db.selectFrom("media").select("id").execute()).toEqual(
      mediaBefore
    )

    await loseLedger(site.db)
    const adopted = await migrate("brunabraz", site)

    expect(adopted.result).toMatchObject({
      applied: [],
      adopted: ["0001-layout-expand"],
    })
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["adopted"])
  })

  test("brunabraz layout fails without the canonical media row", async () => {
    const site = await withBruna()
    await site.db.deleteFrom("media").execute()
    const { deps } = makeDeps([], { loadMigrations: loadCmsRollouts })
    const error = await rejected(
      rolloutStage(
        {
          site: "brunabraz",
          siteDir: siteDir("brunabraz"),
          stage: "staging",
          secrets: site.secrets,
        },
        deps
      )
    )

    expect(codeOf(error)).toBe("missing-media")
    expect((await ledger(site.db)).map(row => row.status)).toEqual(["failed"])
    expect(await menuLabels(site.db, "blog")).toEqual([])
  })
})
