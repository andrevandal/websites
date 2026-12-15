import { describe, expect, test, afterEach, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomBytes } from "node:crypto"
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
type RunOptions = {
  fake?: Fake
  respond?: () => Response
  createStorage?: (config: Record<string, unknown>) => Promise<Storage>
}
type Envelope = Record<
  "ciphertext" | "tag" | "createdAt" | "sha256" | "kid",
  string
>

const DATABASE_URL = "libsql://site-org.turso.io"
const TOKEN = "TOKEN-VALUE-123"
const FIXED_NOW = new Date("2026-12-15T10:20:30.456Z")
const DUMP =
  "PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\nCREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);\nINSERT INTO users VALUES(1,'SENSITIVE-EMAIL@example.test');\nCOMMIT;\n"
const KEY_PATTERN =
  /^_cms-rollout-backups\/site\/staging\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f-]{36}\.enc$/
const identity: RolloutBackupIdentity = {
  site: "site",
  stage: "staging",
  databaseUrl: DATABASE_URL,
}
const spies: { mockRestore: () => void }[] = []

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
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

const fetchStub = (respond: () => Response) => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return respond()
  }
  return { fetch: fetch as typeof globalThis.fetch, calls }
}

const runBackup = (
  secrets: Record<string, string>,
  options: RunOptions = {}
) => {
  const fake = options.fake ?? fakeStorage()
  const network = fetchStub(options.respond ?? (() => new Response(DUMP)))
  const backup = createRolloutBackup({
    fetch: network.fetch,
    createStorage: options.createStorage ?? (async () => fake.storage),
    now: () => FIXED_NOW,
  })
  const input: RolloutBackupInput = { site: "site", stage: "staging", secrets }
  return { fake, network, result: backup(input) }
}

const backupOf = async (key: string) => {
  const { fake, result } = runBackup(secretsFor(key))
  await result
  return fake.uploads[0]!.body
}

describe("createRolloutBackup", () => {
  test("round trip stores an encrypted envelope that decrypts to the exact dump", async () => {
    const key = newKey()
    const { fake, network, result } = runBackup(secretsFor(key))
    const backup = await result
    const upload = fake.uploads[0]!

    expect(fake.uploads).toHaveLength(1)
    expect(upload.key).toMatch(KEY_PATTERN)
    expect(upload.contentType).toBe("application/octet-stream")
    expect(upload.cacheControl).toBe("no-store")
    expect(fake.downloads).toEqual([upload.key])
    expect(backup).toEqual({ key: upload.key, checksum: sha256(upload.body) })

    expect(network.calls).toHaveLength(1)

    const call = network.calls[0]!

    // Row ids are kept so a full-text index restores against the same rows.
    expect(call.url).toBe(
      "https://site-org.turso.io/dump?preserve_row_ids=true"
    )
    expect(call.init.redirect).toBe("manual")
    expect(call.init.signal).toBeInstanceOf(AbortSignal)
    expect(call.init.headers).toEqual({ authorization: `Bearer ${TOKEN}` })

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

  test("backup output is restorable SQL in an isolated SQLite database", async () => {
    const key = newKey()
    const sql = new TextDecoder().decode(
      decryptRolloutBackup(await backupOf(key), key, identity)
    )
    const db = new Database(":memory:")
    try {
      db.exec(sql)

      expect(db.query("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      })
      expect(db.query("SELECT email FROM users").all()).toEqual([
        { email: "SENSITIVE-EMAIL@example.test" },
      ])
    } finally {
      db.close()
    }
  })

  const dumpFailures: [string, () => Response, string][] = [
    [
      "fetch rejects",
      () => {
        throw new Error(`boom ${TOKEN}`)
      },
      "Rollout backup: dump request failed",
    ],
    [
      "redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.test/dump" },
        }),
      "Rollout backup: dump request was redirected",
    ],
    [
      "HTTP 500 with token in body",
      () => new Response(`bad ${TOKEN}`, { status: 500 }),
      "Rollout backup: dump request failed with HTTP 500",
    ],
    [
      "empty body",
      () => new Response(new Uint8Array()),
      "Rollout backup: dump was empty",
    ],
    [
      "missing COMMIT",
      () => new Response(DUMP.replace("COMMIT;\n", "")),
      "Rollout backup: dump is incomplete",
    ],
    [
      "COMMIT; ending a truncated value",
      () =>
        new Response(
          DUMP.replace(
            "\nCOMMIT;\n",
            "\nINSERT INTO users VALUES(2,'cut COMMIT;"
          )
        ),
      "Rollout backup: dump is incomplete",
    ],
    [
      "missing PRAGMA header",
      () => new Response(DUMP.replace(/^PRAGMA.*\n/, "")),
      "Rollout backup: dump is incomplete",
    ],
    [
      "content-length larger than body",
      () =>
        new Response(DUMP, {
          headers: { "content-length": String(DUMP.length + 10) },
        }),
      "Rollout backup: dump was truncated",
    ],
  ]

  test.each(dumpFailures)(
    "dump failure (%s) stops before storage and leaks no token",
    async (_name, respond, message) => {
      const { fake, result } = runBackup(secretsFor(newKey()), { respond })
      const error = await captureError(result)

      expect(error.message).toBe(message)
      expect(error.cause).toBeUndefined()
      expect(error.message).not.toContain(TOKEN)
      expect(fake.uploads).toHaveLength(0)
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
    "invalid settings (%s) fail before any network call",
    async (_name, override) => {
      const { fake, network, result } = runBackup({
        ...secretsFor(newKey()),
        ...override,
      })

      await expect(result).rejects.toThrow(/^Rollout backup: /)
      expect(network.calls).toHaveLength(0)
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
