import { describe, expect, test, afterEach, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import type { Client } from "@libsql/client"
import type { Storage } from "emdash"
import { createStorage as createS3Storage } from "../packages/sun-ui-emdash/src/storage/s3-fetch"
import { createRolloutBackup, decryptRolloutBackup } from "./cms-rollout-backup"
import type {
  RolloutBackupIdentity,
  RolloutBackupInput,
} from "./cms-rollout-backup"

type Upload = {
  key: string
  body: Uint8Array
  contentType?: string
  cacheControl?: string
}
type Faults = {
  upload?: Error
  download?: Error
  readback?: (body: Uint8Array) => Uint8Array
}
type Fake = {
  storage: Storage
  uploads: Upload[]
  downloads: string[]
  objects: Map<string, Uint8Array>
}
type ClientHooks = {
  setup?: string[]
  createFails?: Error
  executeFails?: Error
  batchFails?: Error
  beforeBatch?: (db: Client) => Promise<unknown>
}
type RunOptions = {
  fake?: Fake
  client?: ClientHooks
  createStorage?: (config: Record<string, unknown>) => Promise<Storage>
}
type Envelope = Record<
  "ciphertext" | "tag" | "createdAt" | "sha256" | "kid",
  string
>

const DATABASE_URL = "libsql://site-org.turso.io"
const TOKEN = "TOKEN-VALUE-123"
const FIXED_NOW = new Date("2026-12-15T10:20:30.456Z")
const USERS = [
  "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)",
  "INSERT INTO users VALUES(1,'SENSITIVE-EMAIL@example.test')",
]
const DUMP =
  'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\nCREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);\nINSERT INTO "users"(rowid,"id","email") VALUES(1,1,\'SENSITIVE-EMAIL@example.test\');\nCOMMIT;\n'
const KEY_PATTERN =
  /^_cms-rollout-backups\/site\/staging\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f-]{36}\.enc$/
const identity: RolloutBackupIdentity = {
  site: "site",
  stage: "staging",
  databaseUrl: DATABASE_URL,
}
const spies: { mockRestore: () => void }[] = []
const clients: Client[] = []
const dirs: string[] = []

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const client of clients.splice(0)) client.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

const encoder = new TextEncoder()
const newKey = () => `emdash_enc_v1_${randomBytes(32).toString("base64url")}`
const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex")
const secretsFor = (key: string): Record<string, string> => ({
  TURSO_DATABASE_URL: DATABASE_URL,
  TURSO_AUTH_TOKEN: TOKEN,
  S3_ENDPOINT: "https://s3.example.test",
  S3_BUCKET: "bucket",
  S3_ACCESS_KEY_ID: "ACCESS-KEY",
  S3_SECRET_ACCESS_KEY: "SECRET-S3-VALUE",
  EMDASH_ENCRYPTION_KEY: key,
})
const stream = (data: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start: controller => {
      controller.enqueue(data)
      controller.close()
    },
  })
const flipFirstByte = (base64: string) => {
  const data = Buffer.from(base64, "base64")
  data.writeUInt8(data.readUInt8(0) ^ 0xff, 0)
  return data.toString("base64")
}
const captureError = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error("expected the promise to reject")
}

const fakeStorage = (faults: Faults = {}): Fake => {
  const uploads: Upload[] = []
  const downloads: string[] = []
  const objects = new Map<string, Uint8Array>()
  const storage = {
    upload: async (input: Upload) => {
      if (faults.upload) throw faults.upload
      uploads.push(input)
      objects.set(input.key, input.body)
    },
    download: async (key: string) => {
      if (faults.download) throw faults.download
      downloads.push(key)
      const stored = objects.get(key)
      if (!stored) throw new Error("missing object")
      const body = faults.readback?.(stored) ?? stored
      return {
        body: stream(body),
        contentType: "application/octet-stream",
        size: body.byteLength,
      }
    },
  }
  return {
    storage: storage as unknown as Storage,
    uploads,
    downloads,
    objects,
  }
}

// A real local libsql database: the dump's SQL is run by the real engine.
const openDb = async (setup: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "rollout-backup-"))
  dirs.push(dir)
  const path = join(dir, "source.db")
  const db = createClient({ url: `file:${path}` })
  clients.push(db)
  await db.batch(setup, "write")
  return { db, path }
}

// The backup only sees what the Turso driver would give it, plus a record of
// how it used the client.
const fakeClient = (hooks: ClientHooks = {}) => {
  const state = {
    config: undefined as { url: string; authToken: string } | undefined,
    modes: [] as unknown[],
    closed: 0,
  }
  const create = async (config: { url: string; authToken: string }) => {
    state.config = config
    if (hooks.createFails) throw hooks.createFails
    const { db } = await openDb(hooks.setup ?? USERS)
    return {
      execute: async (statement: string) => {
        if (hooks.executeFails) throw hooks.executeFails
        return db.execute(statement)
      },
      batch: async (statements: string[], mode: "read") => {
        state.modes.push(mode)
        if (hooks.batchFails) throw hooks.batchFails
        await hooks.beforeBatch?.(db)
        return db.batch(statements, mode)
      },
      close: () => {
        state.closed += 1
      },
    } as unknown as Client
  }
  return { state, create }
}

const runBackup = (
  secrets: Record<string, string>,
  options: RunOptions = {}
) => {
  const fake = options.fake ?? fakeStorage()
  const database = fakeClient(options.client)
  const backup = createRolloutBackup({
    createClient: database.create,
    createStorage: options.createStorage ?? (async () => fake.storage),
    now: () => FIXED_NOW,
  })
  const input: RolloutBackupInput = { site: "site", stage: "staging", secrets }
  return { fake, database: database.state, result: backup(input) }
}

const backupOf = async (key: string) => {
  const { fake, result } = runBackup(secretsFor(key))
  await result
  return fake.uploads[0]!.body
}

describe("createRolloutBackup", () => {
  test("round trip stores an encrypted envelope that decrypts to the exact dump", async () => {
    const key = newKey()
    const { fake, database, result } = runBackup(secretsFor(key))
    const backup = await result
    const upload = fake.uploads[0]!

    expect(fake.uploads).toHaveLength(1)
    expect(upload.key).toMatch(KEY_PATTERN)
    expect(upload.contentType).toBe("application/octet-stream")
    expect(upload.cacheControl).toBe("no-store")
    expect(fake.downloads).toEqual([upload.key])
    expect(backup).toEqual({ key: upload.key, checksum: sha256(upload.body) })

    // Only the origin and the token reach the driver, and the data comes from
    // one read batch so it is a single snapshot.
    expect(database.config).toEqual({
      url: "https://site-org.turso.io",
      authToken: TOKEN,
    })
    expect(database.modes).toEqual(["read"])
    expect(database.closed).toBe(1)

    const text = new TextDecoder().decode(upload.body)
    for (const secret of ["SENSITIVE-EMAIL", TOKEN, key])
      expect(text).not.toContain(secret)

    expect(decryptRolloutBackup(upload.body, key, identity)).toEqual(
      encoder.encode(DUMP)
    )
  })

  test("writes nothing to the console", async () => {
    for (const method of ["log", "error", "warn", "info"] as const)
      spies.push(spyOn(console, method))
    await runBackup(secretsFor(newKey())).result
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  const dumpFailures: [string, ClientHooks, string][] = [
    [
      "the client cannot be created",
      { createFails: new Error(`boom ${TOKEN}`) },
      "Rollout backup: dump request failed",
    ],
    [
      "reading the schema fails",
      { executeFails: new Error(`boom ${TOKEN}`) },
      "Rollout backup: dump request failed",
    ],
    [
      "the snapshot batch fails with a driver code",
      {
        batchFails: Object.assign(new Error(`HTTP 404 ${TOKEN}`), {
          code: "SERVER_ERROR",
        }),
      },
      "Rollout backup: dump request failed (SERVER_ERROR)",
    ],
    [
      "the schema changes between the reads",
      {
        beforeBatch: db => db.execute("CREATE TABLE added_later (id)"),
      },
      "Rollout backup: the schema changed during the backup",
    ],
    [
      "a virtual table is not FTS5",
      { setup: ["CREATE VIRTUAL TABLE v USING fts4(a)"] },
      "Rollout backup: unsupported virtual table v",
    ],
    [
      "an FTS5 table is contentless",
      { setup: ["CREATE VIRTUAL TABLE v USING fts5(a, content='')"] },
      "Rollout backup: contentless FTS5 table v cannot be restored",
    ],
  ]

  test.each(dumpFailures)(
    "dump failure (%s) stops before storage and leaks no token",
    async (_name, client, message) => {
      const { fake, database, result } = runBackup(secretsFor(newKey()), {
        client,
      })
      const error = await captureError(result)

      expect(error.message).toBe(message)
      expect(error.cause).toBeUndefined()
      expect(error.message).not.toContain(TOKEN)
      expect(fake.uploads).toHaveLength(0)
      // A client that was created is always closed.
      expect(database.closed).toBe(client.createFails ? 0 : 1)
    }
  )

  const invalidSettings: [string, Record<string, string>][] = [
    ["http URL", { TURSO_DATABASE_URL: "http://site-org.turso.io" }],
    ["file URL", { TURSO_DATABASE_URL: "file:///tmp/x.db" }],
    ["userinfo", { TURSO_DATABASE_URL: "libsql://user:pw@site-org.turso.io" }],
    [
      "query string",
      { TURSO_DATABASE_URL: "libsql://site-org.turso.io?authToken=x" },
    ],
    ["path", { TURSO_DATABASE_URL: "libsql://site-org.turso.io/v2" }],
    [
      "malformed encryption key",
      { EMDASH_ENCRYPTION_KEY: "emdash_enc_v1_short" },
    ],
  ]

  test.each(invalidSettings)(
    "invalid settings (%s) fail before any database call",
    async (_name, override) => {
      const { fake, database, result } = runBackup({
        ...secretsFor(newKey()),
        ...override,
      })

      await expect(result).rejects.toThrow(/^Rollout backup: /)
      expect(database.config).toBeUndefined()
      expect(fake.uploads).toHaveLength(0)
    }
  )

  test("missing secrets are named without their values", async () => {
    const { result } = runBackup({ ...secretsFor(newKey()), S3_BUCKET: "" })

    await expect(result).rejects.toThrow(
      "Rollout backup: missing secrets: S3_BUCKET"
    )
  })

  const storageFailures: [string, RunOptions, string][] = [
    [
      "upload rejects",
      {
        fake: fakeStorage({ upload: new Error("S3 SECRET-S3-VALUE failure") }),
      },
      "Rollout backup: upload failed",
    ],
    [
      "createStorage rejects",
      {
        createStorage: async () => {
          throw new Error("S3 SECRET-S3-VALUE failure")
        },
      },
      "Rollout backup: upload failed",
    ],
    [
      "download rejects",
      { fake: fakeStorage({ download: new Error("S3 SECRET-S3-VALUE") }) },
      "Rollout backup: readback failed",
    ],
    [
      "readback differs",
      { fake: fakeStorage({ readback: body => body.map(byte => byte ^ 1) }) },
      "Rollout backup: readback does not match the uploaded object",
    ],
  ]

  test.each(storageFailures)(
    "storage failure (%s) reports a generic error",
    async (_name, options, message) => {
      const error = await captureError(
        runBackup(secretsFor(newKey()), options).result
      )

      expect(error.message).toBe(message)
      expect(error.cause).toBeUndefined()
    }
  )
})

describe("the dump of a real database", () => {
  const SETUP = [
    `CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, body TEXT, score REAL, cover BLOB, deleted_at TEXT)`,
    `CREATE TABLE "odd ""name" (k TEXT PRIMARY KEY, v) WITHOUT ROWID`,
    `CREATE TABLE notes (title TEXT, text TEXT)`,
    `CREATE VIRTUAL TABLE posts_fts USING fts5(slug, body, content='posts', content_rowid='id', tokenize='porter unicode61')`,
    `CREATE VIRTUAL TABLE notes_fts USING fts5(title, text)`,
    `CREATE INDEX posts_slug ON posts(slug)`,
    `CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN INSERT INTO posts_fts(rowid, slug, body) VALUES (new.id, new.slug, new.body); END`,
    `CREATE VIEW live_posts AS SELECT id, slug FROM posts WHERE deleted_at IS NULL`,
    // Row 2 is deleted so the AUTOINCREMENT counter (3) is above the surviving ids.
    `INSERT INTO posts(slug, body, score, cover) VALUES ('hello', 'Running quickly', 0.1 + 0.2, x'00ff10')`,
    `INSERT INTO posts(slug, body, score) VALUES ('gone', 'removed', NULL)`,
    `INSERT INTO posts(slug, body, score) VALUES ('multi', 'line one
line two ''quoted'' \\ back; COMMIT;', -1e300)`,
    `DELETE FROM posts WHERE slug = 'gone'`,
    `INSERT INTO "odd ""name" VALUES ('a', 1), ('b', x'beef'), ('c', 'ünï')`,
    `INSERT INTO notes(rowid, title, text) VALUES (40, 'First', 'zebra crossing'), (7, 'Second', 'quiet lagoon')`,
    `INSERT INTO notes_fts(rowid, title, text) SELECT rowid, title, text FROM notes`,
  ]

  const rows = (db: Database, sql: string) => db.query(sql).all()

  test("restores to the same schema, rows, row ids and search results", async () => {
    const key = newKey()
    const { fake, result } = runBackup(secretsFor(key), {
      client: { setup: SETUP },
    })
    await result
    const sql = new TextDecoder().decode(
      decryptRolloutBackup(fake.uploads[0]!.body, key, identity)
    )
    const source = dirs.at(-1)!
    const restoredPath = join(source, "restored.db")
    // The sqlite3 shell is the documented restore tool; Bun's binding is only a
    // stand-in where the shell is not installed.
    const shell = Bun.which("sqlite3")
    if (shell) {
      const run = Bun.spawnSync([shell, restoredPath], {
        stdin: encoder.encode(sql),
      })

      expect(run.stderr.toString()).toBe("")
      expect(run.exitCode).toBe(0)
    }

    const original = new Database(join(source, "source.db"), { readonly: true })
    const restored = new Database(restoredPath)
    try {
      if (!shell) restored.exec(sql)

      expect(rows(restored, "PRAGMA integrity_check")).toEqual([
        { integrity_check: "ok" },
      ])

      const queries = [
        "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%\\_data' ESCAPE '\\' AND name NOT LIKE '%\\_idx' ESCAPE '\\' AND name NOT LIKE '%\\_docsize' ESCAPE '\\' AND name NOT LIKE '%\\_config' ESCAPE '\\' AND name NOT LIKE '%\\_content' ESCAPE '\\' ORDER BY name",
        "SELECT rowid, * FROM posts ORDER BY rowid",
        'SELECT * FROM "odd ""name" ORDER BY k',
        "SELECT rowid, * FROM notes ORDER BY rowid",
        "SELECT name, seq FROM sqlite_sequence",
        "SELECT rowid, slug FROM posts_fts WHERE posts_fts MATCH 'run'",
        "SELECT rowid, title FROM notes_fts WHERE notes_fts MATCH 'lagoon'",
        "SELECT * FROM live_posts ORDER BY id",
      ]
      for (const query of queries) {
        expect(rows(restored, query)).toEqual(rows(original, query))
        expect(rows(restored, query).length).toBeGreaterThan(0)
      }

      // The counter survived the deleted row, and the float round-tripped exactly.
      expect(rows(restored, "SELECT seq FROM sqlite_sequence")).toEqual([
        { seq: 3 },
      ])
      expect(
        rows(restored, "SELECT score FROM posts WHERE slug = 'hello'")
      ).toEqual([{ score: 0.1 + 0.2 }])
    } finally {
      original.close()
      restored.close()
    }
  })
})

describe("the shared S3 adapter behind the backup", () => {
  // The adapter prints a failed call itself, before the backup can replace the
  // error. Only the object key and the HTTP status may appear in that output.
  const answer = (status: number, body?: string) =>
    new Response(body ?? null, {
      status,
      headers: { "x-amz-request-id": "REQ-123" },
    })
  const denied = () =>
    answer(403, "<Error><Message>SECRET-BODY-TEXT</Message></Error>")
  const failures: [string, (method: string) => Response, string][] = [
    ["upload", denied, "Rollout backup: upload failed"],
    [
      "readback",
      method => (method === "PUT" ? answer(200) : denied()),
      "Rollout backup: readback failed",
    ],
  ]

  test.each(failures)(
    "a rejected %s logs the object key and status, never a secret or the response body",
    async (_name, respond, message) => {
      const logged = spyOn(console, "error").mockImplementation(() => {})
      spies.push(logged)
      const requests: string[] = []
      const realFetch = globalThis.fetch
      globalThis.fetch = (async (input: string | URL | Request) => {
        const { method, url } = input as Request
        requests.push(`${method} ${url}`)
        return respond(method)
      }) as typeof globalThis.fetch
      const key = newKey()
      try {
        const error = await captureError(
          runBackup(secretsFor(key), {
            createStorage: async config => createS3Storage(config),
          }).result
        )

        expect(error.message).toBe(message)
        expect(error.cause).toBeUndefined()
      } finally {
        globalThis.fetch = realFetch
      }

      expect(logged).toHaveBeenCalledTimes(1)

      const output = logged.mock.calls.map(call => call.join(" ")).join("\n")

      expect(output).toContain("403")
      expect(output).toContain("_cms-rollout-backups/site/staging/")

      for (const secret of [
        TOKEN,
        key,
        "SECRET-S3-VALUE",
        "ACCESS-KEY",
        "SECRET-BODY-TEXT",
        "SENSITIVE-EMAIL",
      ]) {
        expect(output).not.toContain(secret)
        // The request line carries no credential either.
        expect(requests.join("\n")).not.toContain(secret)
      }
    }
  )
})

describe("decryptRolloutBackup", () => {
  test("wrong keys throw and a malformed key is rejected", async () => {
    const body = await backupOf(newKey())

    expect(() => decryptRolloutBackup(body, newKey(), identity)).toThrow(
      "Rollout backup: no encryption key matches this backup"
    )
    expect(() =>
      decryptRolloutBackup(body, "emdash_enc_v1_short", identity)
    ).toThrow("Rollout backup: EMDASH_ENCRYPTION_KEY is not a valid EmDash key")
  })

  test("a backup decrypts with any key list containing its encrypting key", async () => {
    const first = newKey()
    const second = newKey()
    const { fake, result } = runBackup(secretsFor(`${first} , ${second}`))
    await result
    const { body } = fake.uploads[0]!

    expect(decryptRolloutBackup(body, `${second},${first}`, identity)).toEqual(
      encoder.encode(DUMP)
    )
    expect(() => decryptRolloutBackup(body, second, identity)).toThrow(
      "Rollout backup: no encryption key matches this backup"
    )
  })

  test("truncated envelope is not valid", async () => {
    const key = newKey()
    const body = await backupOf(key)

    expect(() =>
      decryptRolloutBackup(
        body.slice(0, Math.floor(body.length / 2)),
        key,
        identity
      )
    ).toThrow("Rollout backup: envelope is not valid")
  })

  const tamperings: [string, (envelope: Envelope) => void][] = [
    ["ciphertext", e => (e.ciphertext = flipFirstByte(e.ciphertext))],
    ["tag", e => (e.tag = flipFirstByte(e.tag))],
    ["createdAt", e => (e.createdAt = "2026-12-15T10:20:31.456Z")],
    ["sha256", e => (e.sha256 = "0".repeat(64))],
    ["kid", e => (e.kid = "00000000")],
  ]

  test.each(tamperings)(
    "tampering with %s is rejected",
    async (_name, change) => {
      const key = newKey()
      const envelope = JSON.parse(
        new TextDecoder().decode(await backupOf(key))
      ) as Envelope
      change(envelope)

      expect(() =>
        decryptRolloutBackup(
          encoder.encode(JSON.stringify(envelope)),
          key,
          identity
        )
      ).toThrow()
    }
  )

  const mismatches: [string, RolloutBackupIdentity][] = [
    ["site", { ...identity, site: "other" }],
    ["stage", { ...identity, stage: "production" }],
    ["database", { ...identity, databaseUrl: "libsql://other-org.turso.io" }],
  ]

  test.each(mismatches)(
    "identity mismatch on %s is rejected before decrypting",
    async (_name, expected) => {
      const key = newKey()
      const body = await backupOf(key)

      expect(() => decryptRolloutBackup(body, key, expected)).toThrow(
        "Rollout backup: envelope belongs to a different site, stage or database"
      )
    }
  )
})
