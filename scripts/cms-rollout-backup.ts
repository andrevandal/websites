import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto"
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
  fetch?: typeof fetch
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
const DUMP_TIMEOUT_MS = 120_000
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
// sqld escapes newlines inside text values, so `COMMIT;` on a line of its own
// is the real end of the dump and not the tail of a truncated value.
const DUMP_TAIL = /\nCOMMIT;\s*$/
// libsql-server's /dump takes `preserve_row_ids`; the Turso HTTP reference does
// not list it. Without it rowids are renumbered, which would break a
// full-text index on restore. A server that rejects it fails the backup closed.
const DUMP_PATH = "/dump?preserve_row_ids=true"

const sha256Hex = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex")

const secretValue = (secrets: Record<string, string>, name: string) =>
  secrets[name]?.trim() ?? ""

// Origin is the only part of the database URL that may reach the dump request.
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

const readBody = async (body: ReadableStream<Uint8Array> | null) => {
  if (!body) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- chunks are read serially to bound memory
    const next = await reader.read().catch(() => {
      throw new Error("Rollout backup: dump request failed")
    })
    if (next.done) return Buffer.concat(chunks, size)
    size += next.value.byteLength
    if (size > DUMP_LIMIT_BYTES) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the loop exits right after this cancel
      await reader.cancel()
      throw new Error("Rollout backup: dump exceeds 256 MiB")
    }
    chunks.push(next.value)
  }
}

const requestDump = async (
  fetchDump: typeof fetch,
  origin: string,
  token: string
) => {
  let response: Response
  try {
    response = await fetchDump(`${origin}${DUMP_PATH}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(DUMP_TIMEOUT_MS),
    })
  } catch {
    throw new Error("Rollout backup: dump request failed")
  }
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  )
    throw new Error("Rollout backup: dump request was redirected")

  if (!response.ok) {
    throw new Error(
      `Rollout backup: dump request failed with HTTP ${response.status}`
    )
  }

  const dump = await readBody(response.body)
  // A compressed response declares its encoded length, not the decoded one.
  const declared = response.headers.get("content-length")
  if (
    declared !== null &&
    !response.headers.get("content-encoding") &&
    Number(declared) !== dump.byteLength
  )
    throw new Error("Rollout backup: dump was truncated")

  if (dump.byteLength === 0) throw new Error("Rollout backup: dump was empty")
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(dump)
  } catch {
    throw new Error("Rollout backup: dump is not valid UTF-8")
  }
  if (!DUMP_HEAD.test(text) || !DUMP_TAIL.test(text))
    throw new Error("Rollout backup: dump is incomplete")

  return dump
}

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
  const fetchDump = deps.fetch ?? fetch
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

    const dump = await requestDump(fetchDump, origin, get("TURSO_AUTH_TOKEN"))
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
