import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto"
import type { Client, Row } from "@libsql/client"
import type { Storage } from "emdash"
import { v } from "./utils/schemas"

type RolloutStage = "staging" | "production"
type RolloutBackupInput = {
  site: string
  stage: RolloutStage
  secrets: Record<string, string>
}
type RolloutBackupResult = { key: string; checksum: string }
type RolloutBackupDeps = {
  createClient?: (config: {
    url: string
    authToken: string
  }) => Client | Promise<Client>
  createStorage?: (config: Record<string, unknown>) => Promise<Storage>
  now?: () => Date
}
type RolloutBackupIdentity = {
  site: string
  stage: RolloutStage
  databaseUrl: string
}
type EncryptionKey = { kid: string; bytes: Buffer }
type Metadata = {
  v: 1
  site: string
  stage: RolloutStage
  database: string
  createdAt: string
  kid: string
  sha256: string
}

const DUMP_LIMIT_BYTES = 256 * 1024 * 1024
const KEY_PREFIX = "emdash_enc_v1_"
const REQUIRED_SECRETS = [
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "EMDASH_ENCRYPTION_KEY",
]
const DUMP_HEAD = /^\s*PRAGMA foreign_keys=OFF;\r?\nBEGIN TRANSACTION;/
const DUMP_TAIL = /\nCOMMIT;\s*$/

const sha256Hex = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex")

const secretValue = (secrets: Record<string, string>, name: string) =>
  secrets[name]?.trim() ?? ""

// Origin is the only part of the database URL that may reach the client.
const databaseOrigin = (databaseUrl: string) => {
  let url: URL
  try {
    url = new URL(databaseUrl)
  } catch {
    throw new Error("Rollout backup: TURSO_DATABASE_URL is not a valid URL")
  }
  const bare =
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.pathname === "" || url.pathname === "/")
  if (!["libsql:", "https:"].includes(url.protocol) || !url.hostname || !bare) {
    throw new Error(
      "Rollout backup: TURSO_DATABASE_URL must be a libsql: or https: URL with a host and no credentials, query, fragment or path"
    )
  }
  return `https://${url.host.toLowerCase()}`
}

const databaseFingerprint = (databaseUrl: string) =>
  sha256Hex(databaseOrigin(databaseUrl))

const invalidKey = () =>
  new Error("Rollout backup: EMDASH_ENCRYPTION_KEY is not a valid EmDash key")

const parseEncryptionKeys = (value: string): EncryptionKey[] => {
  const keys = new Map<string, EncryptionKey>()
  for (const entry of value.split(",").map(item => item.trim())) {
    if (entry === "") continue
    if (!entry.startsWith(KEY_PREFIX)) throw invalidKey()
    const body = entry.slice(KEY_PREFIX.length)
    const bytes = Buffer.from(body, "base64url")
    if (bytes.length !== 32 || bytes.toString("base64url") !== body)
      throw invalidKey()

    const kid = sha256Hex(bytes).slice(0, 8)
    keys.set(kid, { kid, bytes })
  }
  if (keys.size === 0) throw invalidKey()
  return [...keys.values()]
}

const aadOf = (metadata: Metadata) =>
  Buffer.from(
    JSON.stringify([
      metadata.v,
      metadata.site,
      metadata.stage,
      metadata.database,
      metadata.createdAt,
      metadata.kid,
      metadata.sha256,
    ])
  )

const deriveKey = (
  key: Buffer,
  salt: Buffer,
  site: string,
  stage: RolloutStage
) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      key,
      salt,
      `website-cms-rollout-backup-v1:${site}:${stage}`,
      32
    )
  )

const seal = (
  dump: Uint8Array,
  identity: { site: string; stage: RolloutStage; database: string },
  createdAt: string,
  key: EncryptionKey
) => {
  const metadata: Metadata = {
    v: 1,
    ...identity,
    createdAt,
    kid: key.kid,
    sha256: sha256Hex(dump),
  }
  const salt = randomBytes(32)
  const nonce = randomBytes(12)
  const cipher = createCipheriv(
    "aes-256-gcm",
    deriveKey(key.bytes, salt, metadata.site, metadata.stage),
    nonce
  )
  cipher.setAAD(aadOf(metadata))
  const ciphertext = Buffer.concat([cipher.update(dump), cipher.final()])
  const envelope = {
    ...metadata,
    salt: salt.toString("base64"),
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  }
  return new TextEncoder().encode(JSON.stringify(envelope))
}

const EnvelopeSchema = v.object({
  v: v.literal(1),
  site: v.string(),
  stage: v.picklist(["staging", "production"]),
  database: v.string(),
  createdAt: v.string(),
  kid: v.string(),
  sha256: v.string(),
  salt: v.string(),
  nonce: v.string(),
  tag: v.string(),
  ciphertext: v.string(),
})

const parseEnvelope = (bytes: Uint8Array) => {
  const invalid = () => new Error("Rollout backup: envelope is not valid")
  let json: unknown
  try {
    json = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw invalid()
  }
  const parsed = v.safeParse(EnvelopeSchema, json)
  if (!parsed.success) throw invalid()
  const envelope = parsed.output
  const decode = (value: string, length: number) => {
    const decoded = Buffer.from(value, "base64")
    if (decoded.length !== length) throw invalid()
    return decoded
  }
  const metadata: Metadata = {
    v: envelope.v,
    site: envelope.site,
    stage: envelope.stage,
    database: envelope.database,
    createdAt: envelope.createdAt,
    kid: envelope.kid,
    sha256: envelope.sha256,
  }
  return {
    metadata,
    salt: decode(envelope.salt, 32),
    nonce: decode(envelope.nonce, 12),
    tag: decode(envelope.tag, 16),
    ciphertext: Buffer.from(envelope.ciphertext, "base64"),
  }
}

const decryptRolloutBackup = (
  envelope: Uint8Array,
  encryptionKey: string,
  expectedIdentity: RolloutBackupIdentity
) => {
  const { metadata, salt, nonce, tag, ciphertext } = parseEnvelope(envelope)
  if (
    metadata.site !== expectedIdentity.site ||
    metadata.stage !== expectedIdentity.stage ||
    metadata.database !== databaseFingerprint(expectedIdentity.databaseUrl)
  ) {
    throw new Error(
      "Rollout backup: envelope belongs to a different site, stage or database"
    )
  }
  const key = parseEncryptionKeys(encryptionKey).find(
    item => item.kid === metadata.kid
  )
  if (!key)
    throw new Error("Rollout backup: no encryption key matches this backup")

  let plaintext: Buffer
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveKey(key.bytes, salt, metadata.site, metadata.stage),
      nonce
    )
    decipher.setAAD(aadOf(metadata))
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error("Rollout backup: authentication failed")
  }
  if (sha256Hex(plaintext) !== metadata.sha256)
    throw new Error("Rollout backup: plaintext checksum mismatch")

  return new Uint8Array(plaintext)
}

const SCHEMA_QUERY = "SELECT type, name, sql FROM sqlite_schema ORDER BY rowid"
const COLUMNS_QUERY =
  "SELECT m.name, p.name FROM sqlite_schema m, pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.name, p.cid"
// FTS5 creates these next to the virtual table; restoring the table recreates them.
const FTS_SHADOW_SUFFIXES = ["_data", "_idx", "_docsize", "_config", "_content"]

type SchemaRow = { type: string; name: string; sql: string }

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const quoteLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`

// Only the error code of a failed call is kept: its message may carry the URL.
const requestFailed = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code
  return new Error(
    typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
      ? `Rollout backup: dump request failed (${code})`
      : "Rollout backup: dump request failed"
  )
}

const asSchemaRows = (rows: Row[]): SchemaRow[] =>
  rows.flatMap(row =>
    // Auto-created indexes have no SQL and come back with their table.
    row[2] === null
      ? []
      : [{ type: String(row[0]), name: String(row[1]), sql: String(row[2]) }]
  )

// One statement per table that yields one INSERT line per row, with SQL's own
// `quote()` doing the escaping so blobs, reals and newlines survive.
const insertQuery = (name: string, columns: string[], withRowid: boolean) => {
  const insert = `INSERT INTO ${quoteIdent(name)}(${[...(withRowid ? ["rowid"] : []), ...columns.map(quoteIdent)].join(",")}) VALUES(`
  const values = [
    ...(withRowid ? ["rowid"] : []),
    ...columns.map(column => `quote(${quoteIdent(column)})`),
  ].join(" || ',' || ")
  return `SELECT ${quoteLiteral(insert)} || ${values} || ');' FROM ${quoteIdent(name)}`
}

// Dumps through the driver because the server's /dump is unavailable on Turso
// group hosts and writes FTS5 tables that do not restore (libsql issue 2287).
const dumpDatabase = async (client: Client) => {
  const io = async <T>(call: Promise<T>) => {
    try {
      return await call
    } catch (failed) {
      throw requestFailed(failed)
    }
  }
  const schema = asSchemaRows((await io(client.execute(SCHEMA_QUERY))).rows)
  const columns = new Map<string, string[]>()
  for (const row of (await io(client.execute(COLUMNS_QUERY))).rows) {
    const table = String(row[0])
    columns.set(table, [...(columns.get(table) ?? []), String(row[1])])
  }

  const fts = new Map<string, "own" | "external">()
  for (const { type, name, sql } of schema) {
    if (type !== "table" || !/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql)) continue
    if (!/\bUSING\s+fts5\b/i.test(sql))
      throw new Error(`Rollout backup: unsupported virtual table ${name}`)
    const content =
      /\bcontent\s*=\s*(?<quote>['"]?)(?<table>\w*)\k<quote>/i.exec(sql)?.groups
        ?.table
    if (content === "") {
      throw new Error(
        `Rollout backup: contentless FTS5 table ${name} cannot be restored`
      )
    }
    fts.set(name, content ? "external" : "own")
  }
  const shadows = new Set(
    [...fts.keys()].flatMap(name =>
      FTS_SHADOW_SUFFIXES.map(suffix => name + suffix)
    )
  )

  const ddl: string[] = []
  const later: string[] = []
  const queries: string[] = []
  const rebuilds: string[] = []
  for (const { type, name, sql } of schema) {
    if (name.startsWith("sqlite_") || shadows.has(name)) continue
    if (type !== "table") {
      later.push(`${sql};`)
      continue
    }
    ddl.push(`${sql};`)
    if (fts.get(name) === "external") {
      rebuilds.push(
        `INSERT INTO ${quoteIdent(name)}(${quoteIdent(name)}) VALUES('rebuild');`
      )
      continue
    }
    const withRowid = !/\bWITHOUT\s+ROWID\b[\s\w,]*$/i.test(sql)
    queries.push(insertQuery(name, columns.get(name) ?? [], withRowid))
  }
  // An AUTOINCREMENT counter can sit above every surviving rowid.
  if (schema.some(row => row.name === "sqlite_sequence")) {
    queries.push(
      "SELECT 'DELETE FROM sqlite_sequence;' UNION ALL SELECT 'INSERT INTO sqlite_sequence(name,seq) VALUES(' || quote(name) || ',' || quote(seq) || ');' FROM sqlite_sequence"
    )
  }

  // A read batch is one snapshot; an interactive transaction would time out.
  const [head, ...results] = await io(
    client.batch([SCHEMA_QUERY, ...queries], "read")
  )
  if (JSON.stringify(asSchemaRows(head!.rows)) !== JSON.stringify(schema))
    throw new Error("Rollout backup: the schema changed during the backup")

  const data = results.flatMap(result => result.rows.map(row => String(row[0])))
  const text = `${[
    "PRAGMA foreign_keys=OFF;",
    "BEGIN TRANSACTION;",
    ...ddl,
    ...data,
    ...rebuilds,
    ...later,
    "COMMIT;",
  ].join("\n")}\n`
  if (!DUMP_HEAD.test(text) || !DUMP_TAIL.test(text))
    throw new Error("Rollout backup: dump is incomplete")
  const dump = Buffer.from(text)
  if (dump.byteLength > DUMP_LIMIT_BYTES)
    throw new Error("Rollout backup: dump exceeds 256 MiB")
  return dump
}

const defaultCreateClient = async (config: {
  url: string
  authToken: string
}) => (await import("@libsql/client")).createClient(config)

const defaultCreateStorage = async (config: Record<string, unknown>) => {
  // Only a real backup needs the storage package's dist entrypoint; read-only
  // rollouts must not depend on it being built.
  const { createStorage } =
    await import("@vandal-websites/sun-ui-emdash/storage/s3-fetch")
  return createStorage(config)
}

const storeEnvelope = async (
  createStorage: (config: Record<string, unknown>) => Promise<Storage>,
  config: Record<string, unknown>,
  key: string,
  envelope: Uint8Array
) => {
  let storage: Storage
  try {
    storage = await createStorage(config)
    await storage.upload({
      key,
      body: envelope,
      contentType: "application/octet-stream",
      cacheControl: "no-store",
    })
  } catch {
    throw new Error("Rollout backup: upload failed")
  }

  let readback: Uint8Array
  try {
    const downloaded = await storage.download(key)
    readback = new Uint8Array(await new Response(downloaded.body).arrayBuffer())
  } catch {
    throw new Error("Rollout backup: readback failed")
  }
  if (sha256Hex(readback) !== sha256Hex(envelope)) {
    throw new Error(
      "Rollout backup: readback does not match the uploaded object"
    )
  }
}

const createRolloutBackup = (deps: RolloutBackupDeps = {}) => {
  const createClient = deps.createClient ?? defaultCreateClient
  const now = deps.now ?? (() => new Date())
  const createStorage = deps.createStorage ?? defaultCreateStorage

  return async ({
    site,
    stage,
    secrets,
  }: RolloutBackupInput): Promise<RolloutBackupResult> => {
    const get = (name: string) => secretValue(secrets, name)
    const missing = REQUIRED_SECRETS.filter(name => get(name) === "")
    if (missing.length)
      throw new Error(`Rollout backup: missing secrets: ${missing.join(", ")}`)

    const origin = databaseOrigin(get("TURSO_DATABASE_URL"))
    const [activeKey] = parseEncryptionKeys(get("EMDASH_ENCRYPTION_KEY"))
    if (!activeKey) throw invalidKey()

    let dump: Buffer
    try {
      const client = await createClient({
        url: origin,
        authToken: get("TURSO_AUTH_TOKEN"),
      })
      try {
        dump = await dumpDatabase(client)
      } finally {
        client.close()
      }
    } catch (error) {
      throw error instanceof Error &&
        error.message.startsWith("Rollout backup: ")
        ? error
        : requestFailed(error)
    }
    const createdAt = now().toISOString()
    const envelope = seal(
      dump,
      { site, stage, database: sha256Hex(origin) },
      createdAt,
      activeKey
    )
    const key = `_cms-rollout-backups/${site}/${stage}/${createdAt.replace(/[:.]/g, "-")}-${randomUUID()}.enc`

    const publicUrl = get("S3_PUBLIC_URL")
    await storeEnvelope(
      createStorage,
      {
        endpoint: get("S3_ENDPOINT"),
        bucket: get("S3_BUCKET"),
        accessKeyId: get("S3_ACCESS_KEY_ID"),
        secretAccessKey: get("S3_SECRET_ACCESS_KEY"),
        region: get("S3_REGION") || "auto",
        ...(publicUrl ? { publicUrl } : {}),
      },
      key,
      envelope
    )
    return { key, checksum: sha256Hex(envelope) }
  }
}

export { createRolloutBackup, decryptRolloutBackup }
export type {
  RolloutBackupDeps,
  RolloutBackupIdentity,
  RolloutBackupInput,
  RolloutBackupResult,
}
