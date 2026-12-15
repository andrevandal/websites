import type { Database } from "emdash"
import type { SeedMenu } from "emdash/seed"
import type { Kysely } from "kysely"
import { ensureMenu, fillByline } from "../../../../scripts/cms-rollout-data"
import type { BylineFieldDefinition } from "../../../../scripts/cms-rollout-data"
import snapshot from "./0001-layout-expand.json"

const { locale, byline } = snapshot

const up = async (db: Kysely<Database>) => {
  let changes = await fillByline(db, {
    slug: byline.slug,
    locale,
    fields: snapshot.bylineFields as BylineFieldDefinition[],
    metadata: { bio: byline.bio, websiteUrl: byline.websiteUrl },
    customFields: byline.customFields,
    avatarStorageKey: byline.avatarStorageKey,
  })
  for (const menu of snapshot.menus)
    // oxlint-disable-next-line eslint/no-await-in-loop -- serial under the rollout lock
    changes += await ensureMenu(db, menu as SeedMenu & { locale: string })
  return changes
}

export { up }
