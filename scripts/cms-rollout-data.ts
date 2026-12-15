/* oxlint-disable eslint/no-await-in-loop -- Rollout operations are serial: each write depends on the previous read and runs under the rollout lock. */
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  BlockTypeRegistry,
  ContentRepository,
  invalidateBylineObjectCache,
  SchemaRegistry,
} from "emdash"
import type {
  ApplySeedBlockTypeInput,
  CreateFieldInput,
  Database,
  Field,
} from "emdash"
import { applySeed } from "emdash/seed"
import type { SeedMenu } from "emdash/seed"
import { sql } from "kysely"
import type { Kysely } from "kysely"

// Failures whose message is written for operators: safe to print, never
// built from SQL, secrets or provider responses.
class RolloutError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "RolloutError"
    this.code = code
  }
}

type PublishedEntryFill = {
  collection: string
  slug: string
  locale: string
  values: Record<string, unknown>
  // Stored values that still count as absent for a field, such as the empty
  // default of a freshly added blocks field or a retired seed ordering.
  sentinels?: Record<string, unknown>
}

type BylineFieldDefinition = {
  slug: string
  label: string
  type: "string" | "text" | "url"
  required?: boolean
  translatable?: boolean
}

type BylineFill = {
  slug: string
  locale: string
  fields: BylineFieldDefinition[]
  metadata?: { bio?: string; websiteUrl?: string }
  customFields: Record<string, string>
  avatarStorageKey?: string
}

const BYLINE_VERSION_KEY = "byline_fields_version"

// seed-content is a first-time baseline: on a seeded stage a rerun replaces
// editor-owned menus, so a missing item there is restored in the admin.
const MISSING_ITEM_ADVICE =
  "If this stage was never seeded, run seed-content once. If it was seeded, restore the item in the admin and do not rerun seed-content."

// Reuse the caller's transaction (a migration grouping several operations
// atomically) or open a short one of our own.
const inTransaction = <T>(
  db: Kysely<Database>,
  run: (trx: Kysely<Database>) => Promise<T>
): Promise<T> => (db.isTransaction ? run(db) : db.transaction().execute(run))

const isBlank = (value: string | null | undefined) =>
  value === null || value === undefined || value === ""

const isBlankJson = (stored: string | null) => {
  if (stored === null) return true
  try {
    const value: unknown = JSON.parse(stored)
    return value === null || value === ""
  } catch {
    return false
  }
}

const withoutLabels = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutLabels)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "label")
      .map(([key, child]) => [key, withoutLabels(child)])
  )
}

const ensureBlockTypes = async (
  db: Kysely<Database>,
  definitions: ApplySeedBlockTypeInput[]
): Promise<number> => {
  const registry = new BlockTypeRegistry(db)
  let changes = 0
  for (const definition of definitions) {
    const existing = await registry.getBlockType(definition.slug)
    if (!existing) {
      await registry.applySeedBlockType(definition, "error")
      changes += 1
      continue
    }
    for (const { version, fields } of definition.versions) {
      const stored = existing.versions.find(item => item.version === version)
      if (
        !stored ||
        !isDeepStrictEqual(withoutLabels(stored.fields), withoutLabels(fields))
      ) {
        throw new RolloutError(
          "incompatible-schema",
          `Block type ${definition.slug} v${version} exists with a different contract. Reconcile it manually before rolling out.`
        )
      }
    }
  }
  return changes
}

const assertCompatibleField = (
  collection: string,
  existing: Field,
  desired: CreateFieldInput
) => {
  const name = `${collection}.${desired.slug}`
  const incompatible = (reason: string) =>
    new RolloutError(
      "incompatible-schema",
      `Field ${name} ${reason}. Reconcile it manually before rolling out.`
    )
  if (existing.type !== desired.type)
    throw incompatible(`is ${existing.type}, the rollout needs ${desired.type}`)
  if (desired.type === "blocks") {
    const allowed = existing.validation?.allowedTypes ?? []
    const retired = existing.validation?.retiredTypes ?? []
    const wanted = desired.validation?.allowedTypes ?? []
    if (wanted.some(type => !allowed.includes(type) || retired.includes(type)))
      throw incompatible("does not allow every block type the rollout needs")
  }
  if (desired.type === "repeater") {
    const have = existing.validation?.subFields ?? []
    const wanted = desired.validation?.subFields ?? []
    if (
      wanted.some(
        sub =>
          !have.some(item => item.slug === sub.slug && item.type === sub.type)
      )
    )
      throw incompatible("lacks sub-fields the rollout needs")
  }
}

const ensureFields = async (
  db: Kysely<Database>,
  collection: string,
  definitions: CreateFieldInput[]
): Promise<number> => {
  const registry = new SchemaRegistry(db)
  if (!(await registry.getCollection(collection))) {
    throw new RolloutError(
      "missing-target",
      `Collection ${collection} does not exist. ${MISSING_ITEM_ADVICE}`
    )
  }
  let changes = 0
  for (const definition of definitions) {
    const existing = await registry.getField(collection, definition.slug)
    if (existing) {
      assertCompatibleField(collection, existing, definition)
      continue
    }
    await registry.createField(collection, definition)
    changes += 1
  }
  return changes
}

const fillPublishedEntry = (
  db: Kysely<Database>,
  { collection, slug, locale, values, sentinels = {} }: PublishedEntryFill
): Promise<number> =>
  inTransaction(db, async trx => {
    const name = `${collection}/${slug} (${locale})`
    const repo = new ContentRepository(trx)
    const entry = await repo.findBySlug(collection, slug, locale)
    if (!entry) {
      throw new RolloutError(
        "missing-target",
        `Entry ${name} does not exist. ${MISSING_ITEM_ADVICE}`
      )
    }
    const patch = Object.fromEntries(
      Object.entries(values).filter(([field]) => {
        const current = entry.data[field]
        return (
          current === undefined ||
          current === null ||
          (Object.hasOwn(sentinels, field) &&
            isDeepStrictEqual(current, sentinels[field]))
        )
      })
    )
    const filled = Object.keys(patch).length
    if (filled === 0) return 0
    // The fill stages a draft revision and publishes it. A collection without
    // revisions saves straight to its columns, where a stale live revision can
    // be promoted over editor edits, so refuse before any write.
    const schema = await new SchemaRegistry(trx).getCollection(collection)
    if (!schema?.supports.includes("revisions")) {
      throw new RolloutError(
        "unsupported",
        `Collection ${collection} does not keep revisions, so ${name} cannot be filled without risking editor changes. Fill it in the admin.`
      )
    }
    // A draft or schedule belongs to an editor: staging our values would
    // publish their unfinished work with it.
    if (
      entry.status !== "published" ||
      entry.draftRevisionId ||
      entry.scheduledAt
    ) {
      throw new RolloutError(
        "editor-state",
        `Entry ${name} is ${entry.status} with a draft or schedule. Publish or discard it, then rerun.`
      )
    }
    await repo.updateDraftAware(collection, entry.id, { data: patch })
    await repo.publish(collection, entry.id)
    const published = await repo.findBySlug(collection, slug, locale)
    if (
      Object.entries(patch).some(
        ([field, value]) => !isDeepStrictEqual(published?.data[field], value)
      )
    ) {
      throw new RolloutError(
        "verification",
        `Entry ${name} does not hold the published values after the update.`
      )
    }
    return filled
  })

const ensureMenu = (
  db: Kysely<Database>,
  menu: SeedMenu & { locale: string }
): Promise<number> =>
  inTransaction(db, async trx => {
    // An existing menu is editor-owned: applySeed would replace its items.
    const existing = await trx
      .selectFrom("_emdash_menus")
      .select("id")
      .where("name", "=", menu.name)
      .where(sql<boolean>`lower(locale) = ${menu.locale.toLowerCase()}`)
      .executeTakeFirst()
    if (existing) return 0
    const result = await applySeed(trx, {
      version: "1",
      defaultLocale: menu.locale,
      menus: [menu],
    })
    return result.menus.created
  })

const readBylineVersion = async (db: Kysely<Database>) => {
  const row = await db
    .selectFrom("options")
    .select("value")
    .where("name", "=", BYLINE_VERSION_KEY)
    .executeTakeFirst()
  const parsed = Number.parseInt(row?.value ?? "0", 10)
  return Number.isFinite(parsed) ? parsed : 0
}

// Same odd (mutating) / even (settled) counter EmDash uses so readers drop
// cached byline field definitions around a change.
const markBylineVersionDirty = (db: Kysely<Database>) =>
  sql`INSERT INTO options (name, value) VALUES ('byline_fields_version', '1') ON CONFLICT(name) DO UPDATE SET value = CASE WHEN CAST(options.value AS INTEGER) % 2 = 0 THEN CAST(CAST(options.value AS INTEGER) + 1 AS TEXT) ELSE options.value END`.execute(
    db
  )

const markBylineVersionClean = (db: Kysely<Database>) =>
  sql`INSERT INTO options (name, value) VALUES ('byline_fields_version', '2') ON CONFLICT(name) DO UPDATE SET value = CASE WHEN CAST(options.value AS INTEGER) % 2 = 0 THEN CAST(CAST(options.value AS INTEGER) + 2 AS TEXT) ELSE CAST(CAST(options.value AS INTEGER) + 1 AS TEXT) END`.execute(
    db
  )

const ensureBylineFields = async (
  db: Kysely<Database>,
  definitions: BylineFieldDefinition[]
): Promise<number> => {
  const missing: BylineFieldDefinition[] = []
  for (const definition of definitions) {
    const existing = await db
      .selectFrom("_emdash_byline_fields")
      .select("type")
      .where("slug", "=", definition.slug)
      .executeTakeFirst()
    if (!existing) missing.push(definition)
    else if (existing.type !== definition.type) {
      throw new RolloutError(
        "incompatible-schema",
        `Byline field ${definition.slug} is ${existing.type}, the rollout needs ${definition.type}. Reconcile it manually before rolling out.`
      )
    }
  }
  // An odd counter left by an interrupted run is settled even when nothing is
  // missing, so cached definitions are not bypassed forever.
  const unsettled = (await readBylineVersion(db)) % 2 === 1
  if (missing.length === 0 && !unsettled) return 0
  await markBylineVersionDirty(db)
  await inTransaction(db, async trx => {
    const last = await trx
      .selectFrom("_emdash_byline_fields")
      .select(({ fn }) => fn.max<number | null>("sort_order").as("max"))
      .executeTakeFirst()
    let order = (last?.max ?? -1) + 1
    const now = new Date().toISOString()
    for (const definition of missing) {
      await trx
        .insertInto("_emdash_byline_fields")
        .values({
          id: randomUUID(),
          slug: definition.slug,
          label: definition.label,
          type: definition.type,
          required: definition.required ? 1 : 0,
          translatable: definition.translatable === false ? 0 : 1,
          sort_order: order,
          created_at: now,
          updated_at: now,
        })
        .onConflict(conflict => conflict.column("slug").doNothing())
        .execute()
      order += 1
    }
  })
  await markBylineVersionClean(db)
  return missing.length
}

type BylineRow = {
  id: string
  bio: string | null
  website_url: string | null
  avatar_media_id: string | null
  translation_group: string | null
}

const findByline = async (
  db: Kysely<Database>,
  slug: string,
  locale: string
): Promise<BylineRow> => {
  const row = await db
    .selectFrom("_emdash_bylines")
    .select([
      "id",
      "bio",
      "website_url",
      "avatar_media_id",
      "translation_group",
    ])
    .where("slug", "=", slug)
    .where("locale", "=", locale)
    .executeTakeFirst()
  if (!row) {
    throw new RolloutError(
      "missing-target",
      `Byline ${slug} (${locale}) does not exist. ${MISSING_ITEM_ADVICE}`
    )
  }
  return row
}

const findAvatar = async (db: Kysely<Database>, storageKey: string) => {
  const media = await db
    .selectFrom("media")
    .select("id")
    .where("storage_key", "=", storageKey)
    .where("status", "=", "ready")
    .executeTakeFirst()
  if (!media) {
    throw new RolloutError(
      "missing-media",
      `No ready media row for ${storageKey}. ${MISSING_ITEM_ADVICE} The rollout never uploads media.`
    )
  }
  return media.id
}

// Fills only what is empty: editor-written bio, links, avatar and custom
// values stay as they are.
const fillByline = async (
  db: Kysely<Database>,
  {
    slug,
    locale,
    fields,
    metadata = {},
    customFields,
    avatarStorageKey,
  }: BylineFill
): Promise<number> => {
  // Read-only preconditions first, so a missing target writes nothing.
  const before = await findByline(db, slug, locale)
  if (avatarStorageKey && !before.avatar_media_id)
    await findAvatar(db, avatarStorageKey)
  const created = await ensureBylineFields(db, fields)
  const filled = await inTransaction(db, async trx => {
    const byline = await findByline(trx, slug, locale)
    const now = new Date().toISOString()
    const columns: {
      bio?: string
      website_url?: string
      avatar_media_id?: string
    } = {}
    if (metadata.bio !== undefined && isBlank(byline.bio))
      columns.bio = metadata.bio
    if (metadata.websiteUrl !== undefined && isBlank(byline.website_url))
      columns.website_url = metadata.websiteUrl
    if (avatarStorageKey && !byline.avatar_media_id)
      columns.avatar_media_id = await findAvatar(trx, avatarStorageKey)
    let changes = Object.keys(columns).length
    if (changes > 0) {
      await trx
        .updateTable("_emdash_bylines")
        .set({ ...columns, updated_at: now })
        .where("id", "=", byline.id)
        .execute()
    }
    for (const [fieldSlug, value] of Object.entries(customFields)) {
      const field = await trx
        .selectFrom("_emdash_byline_fields")
        .select(["id", "translatable"])
        .where("slug", "=", fieldSlug)
        .executeTakeFirst()
      if (!field) {
        throw new RolloutError(
          "missing-target",
          `Byline field ${fieldSlug} is not defined.`
        )
      }
      const encoded = JSON.stringify(value)
      if (field.translatable) {
        const current = await trx
          .selectFrom("_emdash_byline_field_values")
          .select("value")
          .where("byline_id", "=", byline.id)
          .where("field_id", "=", field.id)
          .executeTakeFirst()
        if (current && !isBlankJson(current.value)) continue
        if (current) {
          await trx
            .updateTable("_emdash_byline_field_values")
            .set({ value: encoded, updated_at: now })
            .where("byline_id", "=", byline.id)
            .where("field_id", "=", field.id)
            .execute()
        } else {
          await trx
            .insertInto("_emdash_byline_field_values")
            .values({
              byline_id: byline.id,
              field_id: field.id,
              value: encoded,
            })
            .execute()
        }
      } else {
        const group = byline.translation_group ?? byline.id
        const current = await trx
          .selectFrom("_emdash_byline_field_group_values")
          .select("value")
          .where("translation_group", "=", group)
          .where("field_id", "=", field.id)
          .executeTakeFirst()
        if (current && !isBlankJson(current.value)) continue
        if (current) {
          await trx
            .updateTable("_emdash_byline_field_group_values")
            .set({ value: encoded, updated_at: now })
            .where("translation_group", "=", group)
            .where("field_id", "=", field.id)
            .execute()
        } else {
          await trx
            .insertInto("_emdash_byline_field_group_values")
            .values({
              translation_group: group,
              field_id: field.id,
              value: encoded,
            })
            .execute()
        }
      }
      changes += 1
    }
    return changes
  })
  if (filled > 0) invalidateBylineObjectCache()
  return created + filled
}

export {
  ensureBlockTypes,
  ensureFields,
  ensureMenu,
  fillByline,
  fillPublishedEntry,
  RolloutError,
}
export type { BylineFieldDefinition, BylineFill, PublishedEntryFill }
