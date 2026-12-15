import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateSeed } from "emdash/seed"
import type { SeedFile } from "emdash/seed"
import { composeDemoSeed, hasExistingMenus } from "./seed-demo"

test("detects existing menus without treating a fresh database as seeded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bruna-menu-test-"))
  const databasePath = join(directory, "emdash.db")
  try {
    expect(hasExistingMenus(databasePath)).toBe(false)

    const db = new Database(databasePath)
    try {
      expect(hasExistingMenus(databasePath)).toBe(false)

      db.exec("CREATE TABLE _emdash_menus (id TEXT)")

      expect(hasExistingMenus(databasePath)).toBe(false)

      db.exec("INSERT INTO _emdash_menus VALUES ('edited-menu')")

      expect(hasExistingMenus(databasePath)).toBe(true)
    } finally {
      db.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const basePath = new URL(
  "../websites/brunabraz/seed/seed.json",
  import.meta.url
)
const demoPath = new URL(
  "../websites/brunabraz/seed/seed-demo.json",
  import.meta.url
)

test("structural seed has pages and schemas, but no editorial fixtures", async () => {
  const base = (await Bun.file(basePath).json()) as SeedFile

  expect(base.content?.posts ?? []).toEqual([])
  expect(base.content?.testimonials ?? []).toEqual([])
  expect(base.taxonomies?.flatMap(t => t.terms ?? [])).toEqual([])
  expect(base.content?.pages?.map(p => p.slug).toSorted()).toEqual([
    "aula-ingles-particular",
    "blog",
    "inicio",
  ])
  expect(validateSeed(base).errors).toEqual([])
})

test("composes one valid seed with resolvable category and byline references", async () => {
  const base = (await Bun.file(basePath).json()) as SeedFile
  const demo = (await Bun.file(demoPath).json()) as SeedFile
  const effective = composeDemoSeed(base, demo, false)

  expect(validateSeed(effective).errors).toEqual([])
  expect(effective.content?.posts).toHaveLength(9)
  expect(effective.content?.testimonials).toHaveLength(8)
  expect(effective.content?.pages).toEqual(base.content?.pages)

  const bylines = new Set(effective.bylines?.map(b => b.id))
  const categories = new Set(
    effective.taxonomies?.flatMap(t => t.terms?.map(term => term.slug) ?? [])
  )
  for (const post of effective.content?.posts ?? []) {
    for (const ref of post.bylines ?? [])
      expect(bylines.has(ref.byline)).toBe(true)
    for (const slug of post.taxonomies?.category ?? [])
      expect(categories.has(slug)).toBe(true)
  }

  expect(effective.menus).toEqual(base.menus)
  expect(composeDemoSeed(base, demo, true).menus).toBeUndefined()
  expect(base.menus?.map(m => m.name)).toContain("blog")
})
