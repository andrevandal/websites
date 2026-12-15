/* oxlint-disable eslint/no-await-in-loop -- Rollout operations are serial and run under the rollout lock. */
import { ContentRepository } from "emdash"
import type {
  ApplySeedBlockTypeInput,
  CreateFieldInput,
  Database,
} from "emdash"
import type { SeedMenu } from "emdash/seed"
import type { Kysely } from "kysely"
import {
  ensureBlockTypes,
  ensureFields,
  ensureMenu,
  fillPublishedEntry,
} from "../../../../scripts/cms-rollout-data"
import snapshot from "./0001-v2-expand.json"

const { locale } = snapshot

// An unset field, or the empty default of a blocks field added by this run.
const unset = (value: unknown) =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0)

const up = async (db: Kysely<Database>) => {
  let changes = await ensureBlockTypes(
    db,
    snapshot.blockTypes as ApplySeedBlockTypeInput[]
  )
  for (const [collection, fields] of Object.entries(snapshot.fields))
    changes += await ensureFields(db, collection, fields as CreateFieldInput[])

  // One transaction: the showcase order of both categories moves together.
  changes += await db.transaction().execute(async trx => {
    const repo = new ContentRepository(trx)
    const current = []
    for (const { slug } of snapshot.categories)
      current.push(await repo.findBySlug("categories", slug, locale))
    // v2 swapped the old seed positions. Move them only while both still hold
    // the old order and this run adds the v2 values; otherwise an editor
    // choice stays.
    const swap =
      current.every(
        (row, index) =>
          row?.data["showcase"] === snapshot.categories[index]?.showcase.legacy
      ) &&
      current.some(
        row => unset(row?.data["tagline"]) || unset(row?.data["process"])
      )
    let filled = 0
    for (const { slug, values, showcase } of snapshot.categories) {
      filled += await fillPublishedEntry(trx, {
        collection: "categories",
        slug,
        locale,
        values: swap ? { ...values, showcase: showcase.current } : values,
        sentinels: swap
          ? { process: [], showcase: showcase.legacy }
          : { process: [] },
      })
    }
    return filled
  })

  for (const { slug, values } of snapshot.pages) {
    changes += await fillPublishedEntry(db, {
      collection: "pages",
      slug,
      locale,
      values,
    })
  }
  for (const menu of snapshot.menus)
    changes += await ensureMenu(db, menu as SeedMenu & { locale: string })
  return changes
}

export { up }
