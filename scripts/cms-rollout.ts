/* oxlint-disable eslint/no-await-in-loop -- Migrations and ledger writes are serial: each step depends on the previous one and runs under the rollout lock. */
import { createHash, randomUUID } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { Database } from "emdash"
import { sql } from "kysely"
import type { Kysely } from "kysely"
import { RolloutError } from "./cms-rollout-data"
import type { createSeedDatabase } from "./seed-content"

type CmsRolloutStage = "staging" | "production"

type CmsRolloutMigration = {
  id: string
  checksum: string
  // Count of actual logical changes; 0 means the state already existed.
  up: (db: Kysely<Database>) => Promise<number>
}

type CmsRolloutOptions = {
  site: string
  siteDir: string
  stage: CmsRolloutStage
  secrets: Record<string, string>
  dryRun?: boolean
  // Full hash of the commit the migration files were read from. Recorded as
  // provenance; the caller verifies its checkout, so no env guess is made.
  sourceSha?: string
}

type CmsRolloutResult = {
  status: "no-migrations" | "uninitialized" | "pending" | "current" | "applied"
  applied: string[]
  adopted: string[]
  pending: string[]
  backupKey?: string
}

type CmsRolloutDeps = {
  loadMigrations: (siteDir: string) => Promise<CmsRolloutMigration[]>
  openDatabase: typeof createSeedDatabase
  backup: (input: {
    site: string
    stage: CmsRolloutStage
    secrets: Record<string, string>
  }) => Promise<{ key: string; checksum: string }>
  log: (line: string) => void
}

type LedgerRow = {
  attempt_id: string
  site: string
  stage: string
  migration_id: string
  checksum: string
  status: string
  started_at: string
  finished_at: string | null
  backup_key: string | null
  backup_checksum: string | null
  source_sha: string | null
  error: string | null
}

type LockRow = {
  owner: string
  site: string
  stage: string
  started_at: string
}

type Ledger = { rows: LedgerRow[]; lock: LockRow | undefined; exists: boolean }

const SITE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const STAGES: string[] = ["staging", "production"]
const SOURCE_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MIGRATION_FILE =
  /^(?<number>\d{4})-(?<slug>[a-z0-9]+(?:-[a-z0-9]+)*)\.(?<extension>ts|json)$/
const DB_SECRETS = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"]
const BACKUP_SECRETS = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "EMDASH_ENCRYPTION_KEY",
]
const MESSAGE_LIMIT = 300

const requireSecrets = (secrets: Record<string, string>, names: string[]) => {
  const missing = names.filter(name => !secrets[name])
  if (missing.length > 0) {
    throw new RolloutError(
      "credentials",
      `Missing stage secrets: ${missing.join(", ")}`
    )
  }
}

// Credentials and long values never reach a log line, an error or the ledger.
const redact = (text: string, secrets: Record<string, string>) => {
  const named = new Set([...DB_SECRETS, ...BACKUP_SECRETS])
  let safe = text
  for (const [name, value] of Object.entries(secrets)) {
    if (value && (named.has(name) || value.length >= 8))
      safe = safe.split(value).join("[redacted]")
  }
  return safe
}

const safeMessage = (error: unknown, secrets: Record<string, string>) => {
  const raw = error instanceof Error ? error.message : String(error)
  return redact(raw.split("\n")[0] ?? "", secrets).slice(0, MESSAGE_LIMIT)
}

const tableExists = async (db: Kysely<Database>, name: string) =>
  (
    await sql<{
      name: string
    }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`.execute(
      db
    )
  ).rows.length > 0

// EmDash treats `emdash:setup_complete` as the setup marker; a database
// without even the options table was never initialized.
const isInitialized = async (db: Kysely<Database>) => {
  if (!(await tableExists(db, "options"))) return false
  const row = await db
    .selectFrom("options")
    .select("value")
    .where("name", "=", "emdash:setup_complete")
    .executeTakeFirst()
  if (!row) return false
  try {
    const value: unknown = JSON.parse(row.value)
    return value === true || value === "true"
  } catch {
    return false
  }
}

const readLedger = async (db: Kysely<Database>): Promise<Ledger> => {
  const [hasRollouts, hasLock] = [
    await tableExists(db, "_website_rollouts"),
    await tableExists(db, "_website_rollout_lock"),
  ]
  const rows = hasRollouts
    ? (
        await sql<LedgerRow>`SELECT attempt_id, site, stage, migration_id, checksum, status, started_at, finished_at, backup_key, backup_checksum, source_sha, error FROM _website_rollouts ORDER BY started_at, attempt_id`.execute(
          db
        )
      ).rows
    : []
  const lock = hasLock
    ? (
        await sql<LockRow>`SELECT owner, site, stage, started_at FROM _website_rollout_lock WHERE id = 1`.execute(
          db
        )
      ).rows[0]
    : undefined
  return { rows, lock, exists: hasRollouts || hasLock }
}

const fingerprint = ({ rows, lock, exists }: Ledger) =>
  createHash("sha256")
    .update(JSON.stringify({ rows, lock: lock ?? null, exists }))
    .digest("hex")

const createControlTables = async (db: Kysely<Database>) => {
  await sql`CREATE TABLE IF NOT EXISTS _website_rollout_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    site TEXT NOT NULL,
    stage TEXT NOT NULL,
    started_at TEXT NOT NULL
  )`.execute(db)
  await sql`CREATE TABLE IF NOT EXISTS _website_rollouts (
    attempt_id TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    stage TEXT NOT NULL,
    migration_id TEXT NOT NULL,
    checksum TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'applied', 'adopted', 'failed', 'abandoned')),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    backup_key TEXT,
    backup_checksum TEXT,
    source_sha TEXT,
    error TEXT
  )`.execute(db)
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS _website_rollouts_done ON _website_rollouts (site, migration_id) WHERE status IN ('applied', 'adopted')`.execute(
    db
  )
}

// A database belongs to one site and stage for good: a reused credential
// must not record another site's history.
const assertBound = (ledger: Ledger, site: string, stage: string) => {
  const foreign = [...ledger.rows, ...(ledger.lock ? [ledger.lock] : [])].find(
    entry => entry.site !== site || entry.stage !== stage
  )
  if (foreign) {
    throw new RolloutError(
      "binding",
      `This database is bound to ${foreign.site}/${foreign.stage} rollouts, not ${site}/${stage}.`
    )
  }
}

const planPending = (
  migrations: CmsRolloutMigration[],
  rows: LedgerRow[]
): CmsRolloutMigration[] => {
  const byId = new Map(migrations.map(migration => [migration.id, migration]))
  const done = new Set<string>()
  for (const row of rows) {
    if (row.status !== "applied" && row.status !== "adopted") continue
    const migration = byId.get(row.migration_id)
    if (!migration) {
      throw new RolloutError(
        "history",
        `The ledger records ${row.migration_id} as done, but this site has no such migration.`
      )
    }
    if (migration.checksum !== row.checksum) {
      throw new RolloutError(
        "history",
        `Migration ${row.migration_id} changed after it was recorded. Migrations are immutable: add a new one.`
      )
    }
    done.add(row.migration_id)
  }
  const first = migrations.findIndex(migration => !done.has(migration.id))
  if (first === -1) return []
  const pending = migrations.slice(first)
  const inserted = migrations.find(
    (migration, index) => index > first && done.has(migration.id)
  )
  if (inserted) {
    throw new RolloutError(
      "history",
      `Migration ${migrations[first]?.id} sorts before the recorded ${inserted.id} but was never applied. Renumber it after the last recorded migration.`
    )
  }
  return pending
}

const assertOrdered = (migrations: CmsRolloutMigration[]) => {
  for (const [index, migration] of migrations.entries()) {
    if (index > 0 && !((migrations[index - 1]?.id ?? "") < migration.id)) {
      throw new RolloutError(
        "history",
        `Migration ${migration.id} is duplicated or out of order.`
      )
    }
  }
}

const rolloutError = (
  error: unknown,
  migrationId: string,
  secrets: Record<string, string>
) =>
  error instanceof RolloutError
    ? new RolloutError(
        error.code,
        `Migration ${migrationId} failed: ${safeMessage(error, secrets)}`
      )
    : new RolloutError(
        "migration",
        `Migration ${migrationId} failed: ${safeMessage(error, secrets)}`
      )

const releaseLock = (db: Kysely<Database>, owner: string) =>
  sql`DELETE FROM _website_rollout_lock WHERE id = 1 AND owner = ${owner}`.execute(
    db
  )

// Backup first, so nothing (not even the control tables) is written before a
// verified copy exists; then take the lock in one short transaction.
const acquireLock = async (
  db: Kysely<Database>,
  { site, stage }: { site: string; stage: string },
  expected: string,
  secrets: Record<string, string>
) => {
  const owner = randomUUID()
  const startedAt = new Date().toISOString()
  try {
    await db.transaction().execute(async trx => {
      if (fingerprint(await readLedger(trx)) !== expected) {
        throw new RolloutError(
          "ledger-changed",
          "Another rollout changed this database while the backup ran. Rerun to take a fresh backup."
        )
      }
      await createControlTables(trx)
      await sql`INSERT INTO _website_rollout_lock (id, owner, site, stage, started_at) VALUES (1, ${owner}, ${site}, ${stage}, ${startedAt})`.execute(
        trx
      )
      // Holding the lock proves no other runner is active: leftovers are dead.
      await sql`UPDATE _website_rollouts SET status = 'abandoned', finished_at = ${startedAt} WHERE site = ${site} AND status = 'running'`.execute(
        trx
      )
    })
  } catch (error) {
    if (error instanceof RolloutError) throw error
    throw new RolloutError(
      "lock",
      `Could not take the rollout lock: ${safeMessage(error, secrets)}`
    )
  }
  return owner
}

const runMigrations = async (
  db: Kysely<Database>,
  pending: CmsRolloutMigration[],
  context: {
    site: string
    stage: string
    owner: string
    backup: { key: string; checksum: string }
    sourceSha: string | null
    secrets: Record<string, string>
    log: (line: string) => void
  }
) => {
  const { site, stage, owner, backup, sourceSha, secrets, log } = context
  const applied: string[] = []
  const adopted: string[] = []
  for (const migration of pending) {
    const attempt = randomUUID()
    try {
      // One statement checks that this run still holds the lock and records
      // the attempt. A lock someone else recovered meanwhile therefore stops
      // this run before it writes any more content.
      const recorded =
        await sql`INSERT INTO _website_rollouts (attempt_id, site, stage, migration_id, checksum, status, started_at, backup_key, backup_checksum, source_sha) SELECT ${attempt}, ${site}, ${stage}, ${migration.id}, ${migration.checksum}, 'running', ${new Date().toISOString()}, ${backup.key}, ${backup.checksum}, ${sourceSha} WHERE EXISTS (SELECT 1 FROM _website_rollout_lock WHERE id = 1 AND owner = ${owner})`.execute(
          db
        )
      if (recorded.numAffectedRows !== 1n) {
        throw new RolloutError(
          "lock",
          "This run no longer holds the rollout lock, so it stopped before changing more content. Check the run that took over, then rerun."
        )
      }
      const changes = await migration.up(db)
      if (!Number.isInteger(changes) || changes < 0)
        throw new RolloutError("migration", "reported an invalid change count")
      const status = changes > 0 ? "applied" : "adopted"
      await sql`UPDATE _website_rollouts SET status = ${status}, finished_at = ${new Date().toISOString()} WHERE attempt_id = ${attempt}`.execute(
        db
      )
      if (changes > 0) {
        applied.push(migration.id)
        log(`Applied ${migration.id} (${changes} change(s))`)
      } else {
        adopted.push(migration.id)
        log(`Adopted ${migration.id} (state already present)`)
      }
    } catch (error) {
      const failure = rolloutError(error, migration.id, secrets)
      try {
        await sql`UPDATE _website_rollouts SET status = 'failed', finished_at = ${new Date().toISOString()}, error = ${failure.code} WHERE attempt_id = ${attempt}`.execute(
          db
        )
        await releaseLock(db, owner)
      } catch {
        // Cleanup is unconfirmed: keep the lock rather than claim it is free.
        throw new RolloutError(
          failure.code,
          `${failure.message} The rollout lock was kept because cleanup could not be confirmed.`
        )
      }
      throw failure
    }
  }
  try {
    await releaseLock(db, owner)
  } catch {
    throw new RolloutError(
      "lock",
      "The rollout finished but its lock could not be released. Verify nothing is running, then remove the lock row for this owner."
    )
  }
  return { applied, adopted }
}

const rolloutStage = async (
  options: CmsRolloutOptions,
  deps: CmsRolloutDeps
): Promise<CmsRolloutResult> => {
  const { site, siteDir, stage, secrets, dryRun = false, sourceSha } = options
  if (!SITE.test(site))
    throw new RolloutError("input", `Invalid site name: ${site}`)
  if (!STAGES.includes(stage))
    throw new RolloutError("input", `Invalid stage: ${stage}`)
  if (sourceSha !== undefined && !SOURCE_SHA.test(sourceSha)) {
    throw new RolloutError(
      "input",
      "The source SHA must be a full commit hash."
    )
  }
  const migrations = await deps.loadMigrations(siteDir)
  assertOrdered(migrations)
  const ids = migrations.map(migration => migration.id)
  if (migrations.length === 0)
    return { status: "no-migrations", applied: [], adopted: [], pending: [] }

  requireSecrets(secrets, DB_SECRETS)
  // Database client errors can carry the URL or token: only a redacted first
  // line leaves this function, and never as a `cause`.
  const unexpected = (error: unknown) =>
    error instanceof RolloutError
      ? error
      : new RolloutError(
          "database",
          `Database error: ${safeMessage(error, secrets)}`
        )
  let db: Kysely<Database>
  try {
    db = await deps.openDatabase({
      url: secrets["TURSO_DATABASE_URL"] ?? "",
      authToken: secrets["TURSO_AUTH_TOKEN"],
    })
  } catch (error) {
    throw unexpected(error)
  }
  try {
    if (!(await isInitialized(db))) {
      deps.log(
        `${site}/${stage}: CMS is not initialized; ${ids.length} migration(s) stay pending until setup and seed-content complete.`
      )
      return { status: "uninitialized", applied: [], adopted: [], pending: ids }
    }
    const ledger = await readLedger(db)
    assertBound(ledger, site, stage)
    const pending = planPending(migrations, ledger.rows)
    if (pending.length === 0) {
      deps.log(`${site}/${stage}: all migrations are already recorded.`)
      return { status: "current", applied: [], adopted: [], pending: [] }
    }
    if (ledger.lock) {
      throw new RolloutError(
        "lock",
        `A rollout already holds the lock (owner ${ledger.lock.owner}, since ${ledger.lock.started_at}). Verify that process is stopped, then recover the lock explicitly.`
      )
    }
    requireSecrets(secrets, BACKUP_SECRETS)
    const pendingIds = pending.map(migration => migration.id)
    if (dryRun) {
      deps.log(
        `${site}/${stage}: pending ${pendingIds.join(", ")} (dry run, nothing written).`
      )
      return {
        status: "pending",
        applied: [],
        adopted: [],
        pending: pendingIds,
      }
    }

    let backup: { key: string; checksum: string }
    try {
      backup = await deps.backup({ site, stage, secrets })
    } catch (error) {
      throw new RolloutError(
        "backup",
        `Backup failed and nothing was changed: ${safeMessage(error, secrets)}`
      )
    }
    // This run never logs the object key (a path in a possibly public bucket);
    // the ledger keeps it. If storage fails, the shared S3 adapter itself
    // prints the key and HTTP status. Neither is a credential: the object is
    // authenticated ciphertext.
    deps.log(`${site}/${stage}: encrypted backup stored and verified.`)

    const owner = await acquireLock(
      db,
      { site, stage },
      fingerprint(ledger),
      secrets
    )
    const { applied, adopted } = await runMigrations(db, pending, {
      site,
      stage,
      owner,
      backup,
      sourceSha: sourceSha ?? null,
      secrets,
      log: deps.log,
    })
    return {
      status: "applied",
      applied,
      adopted,
      pending: [],
      backupKey: backup.key,
    }
  } catch (error) {
    throw unexpected(error)
  } finally {
    await db.destroy()
  }
}

// Migrations are `<4 digits>-<slug>.ts` plus `<same name>.json`. The checksum
// covers both files so editing either one after it was recorded is caught.
const loadCmsRollouts = async (
  siteDir: string
): Promise<CmsRolloutMigration[]> => {
  const dir = resolve(siteDir, "seed", "migrations")
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const files = new Map<string, Set<string>>()
  const numbers = new Map<string, string>()
  for (const name of names.toSorted()) {
    const parts = MIGRATION_FILE.exec(name)?.groups as
      | { number: string; slug: string; extension: string }
      | undefined
    if (!parts) {
      throw new RolloutError(
        "migrations",
        `Unexpected entry in seed/migrations: ${name}`
      )
    }
    const { number, slug, extension } = parts
    const id = `${number}-${slug}`
    const owner = numbers.get(number)
    if (owner && owner !== id) {
      throw new RolloutError(
        "migrations",
        `Migrations ${owner} and ${id} share the number ${number}.`
      )
    }
    numbers.set(number, id)
    files.set(id, (files.get(id) ?? new Set()).add(extension))
  }
  const migrations: CmsRolloutMigration[] = []
  for (const [id, extensions] of files) {
    if (!extensions.has("ts") || !extensions.has("json")) {
      throw new RolloutError(
        "migrations",
        `Migration ${id} needs both ${id}.ts and ${id}.json.`
      )
    }
    const hash = createHash("sha256")
    for (const name of [`${id}.ts`, `${id}.json`]) {
      const bytes = await readFile(join(dir, name))
      hash.update(`${name}\0${bytes.length}\0`)
      hash.update(bytes)
    }
    const loaded: Record<string, unknown> = await import(
      pathToFileURL(join(dir, `${id}.ts`)).href
    )
    const { up } = loaded
    if (Object.keys(loaded).join() !== "up" || typeof up !== "function") {
      throw new RolloutError(
        "migrations",
        `Migration ${id} must export only an up function.`
      )
    }
    migrations.push({
      id,
      checksum: hash.digest("hex"),
      up: up as CmsRolloutMigration["up"],
    })
  }
  return migrations
}

export { loadCmsRollouts, rolloutStage }
export type {
  CmsRolloutDeps,
  CmsRolloutMigration,
  CmsRolloutOptions,
  CmsRolloutResult,
}
