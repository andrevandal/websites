import { afterEach, describe, expect, test } from "bun:test"
import { ContentRepository, RevisionRepository } from "emdash"
import type {
  ApplySeedBlockTypeInput,
  CreateFieldInput,
  Database,
} from "emdash"
import type { SeedMenu } from "emdash/seed"
import { sql } from "kysely"
import type { Kysely, KyselyPlugin } from "kysely"
import {
  ensureBlockTypes,
  ensureFields,
  ensureMenu,
  fillByline,
  fillPublishedEntry,
  RolloutError,
} from "./cms-rollout-data"
import { createSeedDatabase } from "./seed-content"
import { createEmDashTestDb } from "./utils/emdash-test-db"
import type { EmDashTestDb } from "./utils/emdash-test-db"

const LOCALE = "pt-BR"

const baseSeed = {
  version: "1",
  meta: { name: "rollout-data" },
  defaultLocale: LOCALE,
  collections: [
    {
      slug: "pages",
      label: "Pages",
      labelSingular: "Page",
      supports: ["drafts", "revisions"],
      fields: [
        { slug: "title", label: "Title", type: "string" },
        { slug: "count", label: "Count", type: "integer" },
        { slug: "note", label: "Note", type: "string" },
      ],
    },
  ],
  content: {
    pages: [
      {
        id: "page-home",
        slug: "inicio",
        status: "published",
        data: { title: "Home", count: 0, note: "" },
      },
    ],
  },
  menus: [
    {
      name: "primary",
      label: "Main",
      items: [{ type: "custom", label: "Editor item", url: "/editor" }],
    },
  ],
}

const processStage: ApplySeedBlockTypeInput = {
  slug: "process_stage",
  label: "Process stage",
  category: "Content",
  currentVersion: 1,
  versions: [
    {
      version: 1,
      fields: [
        { slug: "title", label: "Title", type: "string", required: true },
      ],
    },
  ],
}

const heroFields: CreateFieldInput[] = [
  { slug: "hero_title", label: "Hero title", type: "string" },
  { slug: "hero_subtitle", label: "Hero subtitle", type: "text" },
]

const fixtures: { db: Kysely<Database>; local: EmDashTestDb }[] = []

const open = async (seed: object = baseSeed) => {
  const local = await createEmDashTestDb(seed)
  const db = await createSeedDatabase({ url: `file:${local.databasePath}` })
  fixtures.push({ db, local })
  return db
}

afterEach(async () => {
  for (const { db, local } of fixtures.splice(0)) {
    await db.destroy()
    await local.cleanup()
  }
})

const page = async (db: Kysely<Database>, slug = "inicio") => {
  const entry = await new ContentRepository(db).findBySlug(
    "pages",
    slug,
    LOCALE
  )
  if (!entry) throw new Error(`missing page ${slug}`)
  return entry
}

const revisions = async (db: Kysely<Database>) =>
  new RevisionRepository(db).findByEntry("pages", (await page(db)).id)

const rejected = async (run: Promise<unknown>) => {
  try {
    await run
  } catch (error) {
    return error
  }
  throw new Error("expected the operation to be rejected")
}

describe("schema operations", () => {
  test("add missing fields in order, adopt existing ones and keep editor labels", async () => {
    const db = await open()

    expect(await ensureFields(db, "pages", heroFields)).toBe(2)
    expect(await ensureFields(db, "pages", heroFields)).toBe(0)

    await db
      .updateTable("_emdash_fields")
      .set({ label: "Editor label" })
      .where("slug", "=", "hero_title")
      .execute()

    expect(
      await ensureFields(db, "pages", [
        { slug: "hero_title", label: "Snapshot label", type: "string" },
      ])
    ).toBe(0)

    const rows = await db
      .selectFrom("_emdash_fields")
      .select(["slug", "label", "type", "sort_order"])
      .orderBy("sort_order")
      .execute()

    expect(rows.map(row => row.slug)).toEqual([
      "title",
      "count",
      "note",
      "hero_title",
      "hero_subtitle",
    ])
    expect(rows.find(row => row.slug === "hero_title")?.label).toBe(
      "Editor label"
    )
    expect((await page(db)).data).toMatchObject({ title: "Home", count: 0 })
  })

  test("refuse a field whose type differs and a collection that is absent", async () => {
    const db = await open()
    const incompatible = await rejected(
      ensureFields(db, "pages", [
        { slug: "title", label: "Title", type: "text" },
        { slug: "hero_title", label: "Hero title", type: "string" },
      ])
    )

    expect(incompatible).toBeInstanceOf(RolloutError)
    expect((incompatible as RolloutError).code).toBe("incompatible-schema")
    // The first incompatible field stops the run before any later field.
    expect(
      await new ContentRepository(db).findBySlug("pages", "inicio", LOCALE)
    ).not.toBeNull()
    expect(
      (
        await db
          .selectFrom("_emdash_fields")
          .select("slug")
          .where("slug", "=", "hero_title")
          .execute()
      ).length
    ).toBe(0)

    const missing = await rejected(ensureFields(db, "nowhere", heroFields))

    expect((missing as RolloutError).code).toBe("missing-target")
  })

  test("adopt a block type with the same contract and refuse a different one", async () => {
    const db = await open()

    expect(await ensureBlockTypes(db, [processStage])).toBe(1)
    expect(await ensureBlockTypes(db, [processStage])).toBe(0)
    expect(
      await ensureBlockTypes(db, [
        { ...processStage, label: "Editor renamed", category: "Other" },
      ])
    ).toBe(0)

    const different = await rejected(
      ensureBlockTypes(db, [
        {
          ...processStage,
          versions: [
            {
              version: 1,
              fields: [{ slug: "title", label: "Title", type: "text" }],
            },
          ],
        },
      ])
    )

    expect((different as RolloutError).code).toBe("incompatible-schema")
  })

  test("refuse a blocks field that does not allow every needed block type", async () => {
    const db = await open()
    await ensureBlockTypes(db, [
      processStage,
      { ...processStage, slug: "other_stage", label: "Other" },
    ])
    await ensureFields(db, "pages", [
      {
        slug: "stages",
        label: "Stages",
        type: "blocks",
        validation: { allowedTypes: ["process_stage"] },
      },
    ])
    const wanted: CreateFieldInput = {
      slug: "stages",
      label: "Stages",
      type: "blocks",
      validation: { allowedTypes: ["process_stage", "other_stage"] },
    }
    const error = await rejected(ensureFields(db, "pages", [wanted]))

    expect((error as RolloutError).code).toBe("incompatible-schema")
  })
})

describe("published entries", () => {
  const withHero = async () => {
    const db = await open()
    await ensureFields(db, "pages", heroFields)
    return db
  }

  test("fill absent values, keep revision, columns and publication date in agreement", async () => {
    const db = await withHero()
    const before = await page(db)
    const countBefore = (await revisions(db)).length

    const values = { hero_title: "Hero", hero_subtitle: "Sub", title: "Snap" }

    expect(
      await fillPublishedEntry(db, {
        collection: "pages",
        slug: "inicio",
        locale: LOCALE,
        values,
      })
    ).toBe(2)

    const after = await page(db)

    // `title` already had a value: editor copy is never replaced.
    expect(after.data).toMatchObject({
      title: "Home",
      hero_title: "Hero",
      hero_subtitle: "Sub",
    })
    expect(after.status).toBe("published")
    expect(after.draftRevisionId).toBeNull()
    expect(after.publishedAt).toBe(before.publishedAt)

    const all = await revisions(db)

    expect(all.length).toBe(countBefore + 1)

    const live = all.find(revision => revision.id === after.liveRevisionId)

    expect(live?.data).toMatchObject({
      hero_title: "Hero",
      hero_subtitle: "Sub",
    })

    const row = await sql<{ hero_title: string; hero_subtitle: string }>`
      SELECT hero_title, hero_subtitle FROM ec_pages WHERE id = ${after.id}
    `.execute(db)

    expect(row.rows[0]).toEqual({ hero_title: "Hero", hero_subtitle: "Sub" })

    // A rerun adopts: no new revision, no version bump.
    expect(
      await fillPublishedEntry(db, {
        collection: "pages",
        slug: "inicio",
        locale: LOCALE,
        values,
      })
    ).toBe(0)
    expect((await revisions(db)).length).toBe(countBefore + 1)
    expect((await page(db)).version).toBe(after.version)
  })

  test("treat false-like values as present unless a sentinel names them", async () => {
    const db = await withHero()
    const fill = { collection: "pages", slug: "inicio", locale: LOCALE }

    expect(
      await fillPublishedEntry(db, { ...fill, values: { count: 5, note: "x" } })
    ).toBe(0)
    expect(
      await fillPublishedEntry(db, {
        ...fill,
        values: { count: 5, note: "x" },
        sentinels: { count: 0 },
      })
    ).toBe(1)
    expect((await page(db)).data).toMatchObject({ count: 5, note: "" })
  })

  test("refuse editor drafts, schedules and unpublished rows without changing them", async () => {
    const db = await withHero()
    const repo = new ContentRepository(db)
    const entry = await page(db)
    const fill = {
      collection: "pages",
      slug: "inicio",
      locale: LOCALE,
      values: { hero_title: "Hero" },
    }

    await repo.updateDraftAware("pages", entry.id, {
      data: { title: "Editor draft" },
    })
    const draft = await rejected(fillPublishedEntry(db, fill))

    expect((draft as RolloutError).code).toBe("editor-state")
    expect((await page(db)).data.hero_title).toBeUndefined()
    expect((await page(db)).draftRevisionId).not.toBeNull()

    // A satisfied row never publishes an unrelated draft.
    expect(
      await fillPublishedEntry(db, { ...fill, values: { title: "Home" } })
    ).toBe(0)
    expect((await page(db)).draftRevisionId).not.toBeNull()

    await sql`UPDATE ec_pages SET draft_revision_id = NULL, status = 'scheduled', scheduled_at = '2099-01-01T00:00:00.000Z' WHERE id = ${entry.id}`.execute(
      db
    )

    expect(
      ((await rejected(fillPublishedEntry(db, fill))) as RolloutError).code
    ).toBe("editor-state")

    await sql`UPDATE ec_pages SET status = 'draft', scheduled_at = NULL WHERE id = ${entry.id}`.execute(
      db
    )

    expect(
      ((await rejected(fillPublishedEntry(db, fill))) as RolloutError).code
    ).toBe("editor-state")
    expect((await page(db)).data.hero_title).toBeUndefined()
  })

  test("fail actionably when the entry does not exist", async () => {
    const db = await withHero()
    const error = await rejected(
      fillPublishedEntry(db, {
        collection: "pages",
        slug: "ausente",
        locale: LOCALE,
        values: { hero_title: "x" },
      })
    )

    expect((error as RolloutError).code).toBe("missing-target")
    // seed-content replaces editor menus on a seeded stage: never advise it there.
    expect((error as RolloutError).message).toContain(
      "do not rerun seed-content"
    )
  })

  test("join a caller transaction so grouped fills commit or roll back together", async () => {
    const db = await withHero()
    const fill = {
      collection: "pages",
      slug: "inicio",
      locale: LOCALE,
      values: { hero_title: "Hero" },
    }
    const failure = new Error("stop")
    const error = await rejected(
      db.transaction().execute(async trx => {
        await fillPublishedEntry(trx, fill)
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect((await page(db)).data.hero_title).toBeUndefined()
  })
})

describe("published entries in other collection shapes", () => {
  const notesSeed = {
    version: "1",
    meta: { name: "rollout-notes" },
    defaultLocale: LOCALE,
    collections: [
      {
        slug: "notes",
        label: "Notes",
        labelSingular: "Note",
        supports: ["drafts"],
        fields: [{ slug: "title", label: "Title", type: "string" }],
      },
    ],
    content: {
      notes: [
        {
          id: "note-1",
          slug: "um",
          status: "published",
          data: { title: "Old title" },
        },
      ],
    },
  }

  // Same wiring as Pedro: posts hold one category, a category lists its posts.
  const linkedSeed = {
    version: "1",
    meta: { name: "rollout-links" },
    defaultLocale: LOCALE,
    relations: [
      {
        slug: "posts_category",
        parentCollection: "posts",
        childCollection: "categories",
        parentLabel: "Posts",
        parentLabelSingular: "Post",
        childLabel: "Category",
        childLabelSingular: "Category",
        maxChildrenPerParent: 1,
        maxParentsPerChild: null,
      },
    ],
    collections: [
      {
        slug: "categories",
        label: "Categories",
        labelSingular: "Category",
        supports: ["drafts", "revisions"],
        fields: [
          { slug: "name", label: "Name", type: "string" },
          { slug: "tagline", label: "Tagline", type: "string" },
          {
            slug: "posts",
            label: "Posts",
            type: "reference",
            validation: {
              relation: "posts_category",
              relationSide: "child",
              targetCollection: "posts",
            },
          },
        ],
      },
      {
        slug: "posts",
        label: "Posts",
        labelSingular: "Post",
        supports: ["drafts", "revisions"],
        fields: [
          { slug: "title", label: "Title", type: "string" },
          {
            slug: "category",
            label: "Category",
            type: "reference",
            validation: {
              relation: "posts_category",
              relationSide: "parent",
              targetCollection: "categories",
            },
          },
        ],
      },
    ],
    content: {
      categories: [
        {
          id: "category-a",
          slug: "a",
          status: "published",
          data: { name: "A" },
        },
      ],
      posts: [
        {
          id: "post-um",
          slug: "um",
          status: "published",
          data: { title: "Um", category: "$ref:category-a" },
        },
        {
          id: "post-dois",
          slug: "dois",
          status: "published",
          data: { title: "Dois", category: "$ref:category-a" },
        },
      ],
    },
  }

  const links = async (db: Kysely<Database>) =>
    (
      await sql<{
        parent_group: string
        child_group: string
        sort_order: number
      }>`SELECT parent_group, child_group, sort_order FROM _emdash_content_references ORDER BY parent_group, child_group`.execute(
        db
      )
    ).rows

  test("refuse to fill a collection that keeps no revisions and leave editor columns alone", async () => {
    const db = await open(notesSeed)
    await ensureFields(db, "notes", [
      { slug: "extra", label: "Extra", type: "string" },
    ])
    const repo = new ContentRepository(db)
    const seeded = await repo.findBySlug("notes", "um", LOCALE)
    if (!seeded) throw new Error("missing note")
    // The collection once kept revisions, so an old snapshot is still its live
    // one, and an editor has changed a column since.
    const snapshot = await new RevisionRepository(db).create({
      collection: "notes",
      entryId: seeded.id,
      data: { title: "Old title" },
    })
    await sql`UPDATE ec_notes SET live_revision_id = ${snapshot.id}, title = 'Editor title' WHERE id = ${seeded.id}`.execute(
      db
    )
    const before = await repo.findBySlug("notes", "um", LOCALE)

    expect(before?.data["title"]).toBe("Editor title")

    const fill = { collection: "notes", slug: "um", locale: LOCALE }
    const error = await rejected(
      fillPublishedEntry(db, { ...fill, values: { extra: "Filled" } })
    )

    expect((error as RolloutError).code).toBe("unsupported")
    expect(await repo.findBySlug("notes", "um", LOCALE)).toEqual(before)

    // A satisfied entry needs no write, so it is still adopted.
    expect(
      await fillPublishedEntry(db, { ...fill, values: { title: "Old title" } })
    ).toBe(0)
  })

  test("keep the live relation links when filling a category", async () => {
    const db = await open(linkedSeed)
    const repo = new ContentRepository(db)
    const before = await links(db)

    expect(before).toHaveLength(2)

    expect(
      await fillPublishedEntry(db, {
        collection: "categories",
        slug: "a",
        locale: LOCALE,
        values: { tagline: "Tag" },
      })
    ).toBe(1)

    expect(await links(db)).toEqual(before)

    const category = await repo.findBySlug("categories", "a", LOCALE)

    expect(category?.data["tagline"]).toBe("Tag")
    expect(category?.status).toBe("published")
    expect(category?.draftRevisionId).toBeNull()
  })
})

describe("menus", () => {
  const blog: SeedMenu & { locale: string } = {
    name: "blog",
    label: "Blog",
    locale: LOCALE,
    items: [
      {
        type: "custom",
        label: "Parent",
        url: "/blog/a",
        children: [
          { type: "custom", label: "Child 1", url: "/blog/a/1" },
          { type: "custom", label: "Child 2", url: "/blog/a/2" },
        ],
      },
      {
        type: "custom",
        label: "Social",
        url: "https://x.test",
        target: "_blank",
      },
    ],
  }

  const itemsOf = (db: Kysely<Database>, name: string) =>
    db
      .selectFrom("_emdash_menu_items")
      .innerJoin(
        "_emdash_menus",
        "_emdash_menus.id",
        "_emdash_menu_items.menu_id"
      )
      .select([
        "_emdash_menu_items.id as id",
        "_emdash_menu_items.parent_id as parent",
        "_emdash_menu_items.label as label",
        "_emdash_menu_items.sort_order as sort",
        "_emdash_menu_items.target as target",
      ])
      .where("_emdash_menus.name", "=", name)
      .orderBy("_emdash_menu_items.sort_order")
      .execute()

  test("create a missing nested menu once and leave an editor menu alone", async () => {
    const db = await open()

    expect(await ensureMenu(db, blog)).toBe(1)

    const items = await itemsOf(db, "blog")

    expect(items.map(item => item.label).toSorted()).toEqual([
      "Child 1",
      "Child 2",
      "Parent",
      "Social",
    ])

    const parent = items.find(item => item.label === "Parent")

    expect(
      items.filter(item => item.parent === parent?.id).map(item => item.label)
    ).toEqual(["Child 1", "Child 2"])
    expect(items.find(item => item.label === "Social")?.target).toBe("_blank")

    expect(await ensureMenu(db, blog)).toBe(0)
    expect(await itemsOf(db, "blog")).toEqual(items)

    const editorMenu = { ...blog, name: "primary", label: "Changed" }

    expect(await ensureMenu(db, editorMenu)).toBe(0)
    expect((await itemsOf(db, "primary")).map(item => item.label)).toEqual([
      "Editor item",
    ])
  })

  test("leave no partial menu when creating its items fails", async () => {
    const db = await open()
    const failing: KyselyPlugin = {
      transformQuery: ({ node }) => {
        if (
          node.kind === "InsertQueryNode" &&
          JSON.stringify(node.into).includes("_emdash_menu_items")
        )
          throw new Error("items insert failed")
        return node
      },
      transformResult: ({ result }) => Promise.resolve(result),
    }
    await rejected(ensureMenu(db.withPlugin(failing), blog))
    const rows = await db
      .selectFrom("_emdash_menus")
      .select("id")
      .where("name", "=", "blog")
      .execute()

    expect(rows).toEqual([])
  })
})

describe("bylines", () => {
  const AVATAR = "images/blog/authors/bruna-braz.jpg"
  const fields = [
    { slug: "headline", label: "Headline", type: "string" },
    { slug: "cta_label", label: "CTA label", type: "string" },
  ] as const
  const fill = {
    slug: "bruna-braz",
    locale: LOCALE,
    fields: [...fields],
    metadata: { bio: "Snapshot bio", websiteUrl: "https://example.test/aulas" },
    customFields: { headline: "Snapshot headline", cta_label: "Snapshot CTA" },
    avatarStorageKey: AVATAR,
  }

  const setup = async (
    byline: Partial<{
      bio: string | null
      website_url: string | null
      avatar_media_id: string | null
      locale: string
    }> = {},
    withMedia = true
  ) => {
    const db = await open()
    if (withMedia) {
      await db
        .insertInto("media")
        .values({
          id: "media-avatar",
          filename: "bruna-braz.jpg",
          mime_type: "image/jpeg",
          storage_key: AVATAR,
          status: "ready",
        })
        .execute()
    }
    await db
      .insertInto("_emdash_bylines")
      .values({
        id: "byline-1",
        slug: "bruna-braz",
        display_name: "Bruna Braz (editor)",
        translation_group: "byline-1",
        locale: LOCALE,
        is_guest: 0,
        bio: null,
        website_url: null,
        avatar_media_id: null,
        user_id: null,
        ...byline,
      })
      .execute()
    return db
  }

  const bylineRow = (db: Kysely<Database>) =>
    db
      .selectFrom("_emdash_bylines")
      .selectAll()
      .where("id", "=", "byline-1")
      .executeTakeFirstOrThrow()

  const values = async (db: Kysely<Database>) =>
    (
      await db
        .selectFrom("_emdash_byline_field_values")
        .innerJoin(
          "_emdash_byline_fields",
          "_emdash_byline_fields.id",
          "_emdash_byline_field_values.field_id"
        )
        .select(["_emdash_byline_fields.slug as slug", "value"])
        .orderBy("_emdash_byline_fields.sort_order")
        .execute()
    ).map(row => [row.slug, row.value && JSON.parse(row.value)])

  const version = async (db: Kysely<Database>) =>
    Number(
      (
        await db
          .selectFrom("options")
          .select("value")
          .where("name", "=", "byline_fields_version")
          .executeTakeFirstOrThrow()
      ).value
    )

  test("define fields, fill empty profile data and settle the cache version", async () => {
    const db = await setup()
    const versionBefore = await version(db)
    const mediaBefore = await db.selectFrom("media").select("id").execute()

    // 2 fields + bio + website + avatar + 2 custom values
    expect(await fillByline(db, fill)).toBe(7)

    const row = await bylineRow(db)

    expect(row).toMatchObject({
      display_name: "Bruna Braz (editor)",
      bio: "Snapshot bio",
      website_url: "https://example.test/aulas",
      avatar_media_id: "media-avatar",
    })
    expect(await values(db)).toEqual([
      ["headline", "Snapshot headline"],
      ["cta_label", "Snapshot CTA"],
    ])

    const defs = await db
      .selectFrom("_emdash_byline_fields")
      .select(["slug", "type", "translatable"])
      .orderBy("sort_order")
      .execute()

    expect(defs).toEqual([
      { slug: "headline", type: "string", translatable: 1 },
      { slug: "cta_label", type: "string", translatable: 1 },
    ])

    const versionAfter = await version(db)

    expect(versionAfter % 2).toBe(0)
    expect(versionAfter).toBeGreaterThan(versionBefore)
    expect(await db.selectFrom("media").select("id").execute()).toEqual(
      mediaBefore
    )

    // Adoption: nothing changes, not even the cache version.
    expect(await fillByline(db, fill)).toBe(0)
    expect(await version(db)).toBe(versionAfter)
  })

  test("preserve editor-owned bio, links, avatar and custom values", async () => {
    const db = await setup({
      bio: "Editor bio",
      website_url: "https://editor.test",
      avatar_media_id: "media-avatar",
    })
    await fillByline(db, { ...fill, metadata: {}, customFields: {} })
    const field = await db
      .selectFrom("_emdash_byline_fields")
      .select("id")
      .where("slug", "=", "headline")
      .executeTakeFirstOrThrow()
    await db
      .insertInto("_emdash_byline_field_values")
      .values({
        byline_id: "byline-1",
        field_id: field.id,
        value: JSON.stringify("Editor headline"),
      })
      .execute()

    // cta_label has no value row yet: it is the only thing left to fill.
    expect(await fillByline(db, fill)).toBe(1)
    expect(await bylineRow(db)).toMatchObject({
      bio: "Editor bio",
      website_url: "https://editor.test",
      avatar_media_id: "media-avatar",
      display_name: "Bruna Braz (editor)",
    })
    expect(await values(db)).toEqual([
      ["headline", "Editor headline"],
      ["cta_label", "Snapshot CTA"],
    ])
  })

  test("fill empty strings but keep a non-empty link", async () => {
    const db = await setup({ bio: "", website_url: "https://editor.test" })
    await fillByline(db, { ...fill, metadata: {}, customFields: {} })
    const field = await db
      .selectFrom("_emdash_byline_fields")
      .select("id")
      .where("slug", "=", "headline")
      .executeTakeFirstOrThrow()
    await db
      .insertInto("_emdash_byline_field_values")
      .values({ byline_id: "byline-1", field_id: field.id, value: '""' })
      .execute()

    // bio, headline (stored as "") and cta_label (no row)
    expect(await fillByline(db, fill)).toBe(3)
    expect(await bylineRow(db)).toMatchObject({
      bio: "Snapshot bio",
      website_url: "https://editor.test",
    })
    expect((await values(db))[0]).toEqual(["headline", "Snapshot headline"])
  })

  test("write non-translatable values to the translation group", async () => {
    const db = await setup()
    await fillByline(db, {
      ...fill,
      fields: [
        {
          slug: "shared",
          label: "Shared",
          type: "string",
          translatable: false,
        },
      ],
      metadata: {},
      avatarStorageKey: undefined,
      customFields: { shared: "one value" },
    })
    const rows = await db
      .selectFrom("_emdash_byline_field_group_values")
      .select(["translation_group", "value"])
      .execute()

    expect(rows).toEqual([
      { translation_group: "byline-1", value: JSON.stringify("one value") },
    ])
    expect(await values(db)).toEqual([])
  })

  test("fail before any write when the byline or avatar media is missing", async () => {
    const wrongLocale = await setup({ locale: "en" })
    const missingByline = await rejected(fillByline(wrongLocale, fill))

    expect((missingByline as RolloutError).code).toBe("missing-target")

    const noMedia = await setup({}, false)
    const missingMedia = await rejected(fillByline(noMedia, fill))

    expect((missingMedia as RolloutError).code).toBe("missing-media")

    for (const db of [wrongLocale, noMedia]) {
      expect(
        await db.selectFrom("_emdash_byline_fields").select("id").execute()
      ).toEqual([])
    }

    expect((await bylineRow(noMedia)).avatar_media_id).toBeNull()
  })

  test("accept a byline whose avatar is already set without its media row", async () => {
    const db = await setup({ avatar_media_id: null }, false)
    await db
      .insertInto("media")
      .values({
        id: "media-other",
        filename: "other.jpg",
        mime_type: "image/jpeg",
        storage_key: "images/other.jpg",
        status: "ready",
      })
      .execute()
    await db
      .updateTable("_emdash_bylines")
      .set({ avatar_media_id: "media-other" })
      .where("id", "=", "byline-1")
      .execute()
    await fillByline(db, fill)

    expect((await bylineRow(db)).avatar_media_id).toBe("media-other")
  })

  test("refuse an existing byline field of another type and settle an interrupted version", async () => {
    const db = await setup()
    await fillByline(db, { ...fill, metadata: {}, customFields: {} })
    const error = await rejected(
      fillByline(db, {
        ...fill,
        fields: [{ slug: "headline", label: "Headline", type: "url" }],
      })
    )

    expect((error as RolloutError).code).toBe("incompatible-schema")

    await sql`UPDATE options SET value = '3' WHERE name = 'byline_fields_version'`.execute(
      db
    )
    await fillByline(db, { ...fill, metadata: {}, customFields: {} })

    expect((await version(db)) % 2).toBe(0)
  })
})
