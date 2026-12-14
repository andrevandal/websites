#!/usr/bin/env bun
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { validateSeed } from "emdash/seed"
import type { SeedFile } from "emdash/seed"
import {
  captureSeedBylineLocale,
  fixSeedBylineLocale,
} from "./fix-seed-byline-locale"
import { seedExtensions } from "./seed-extensions"

const composeDemoSeed = (
  base: SeedFile,
  demo: SeedFile,
  preserveMenus: boolean
): SeedFile => {
  const taxonomies = new Map(base.taxonomies?.map(t => [t.name, t]))
  for (const taxonomy of demo.taxonomies ?? []) {
    const existing = taxonomies.get(taxonomy.name)
    taxonomies.set(taxonomy.name, {
      ...existing,
      ...taxonomy,
      terms: [...(existing?.terms ?? []), ...(taxonomy.terms ?? [])],
    })
  }
  const content = { ...base.content }
  for (const [collection, entries] of Object.entries(demo.content ?? {}))
    content[collection] = [...(content[collection] ?? []), ...entries]
  // Keep the base bylines: demo posts refer to their seed-local IDs, even on reapply.
  const seed = { ...base, taxonomies: [...taxonomies.values()], content }
  // EmDash replaces menu items even with onConflict=skip. Never reset an editor's menu.
  if (preserveMenus) delete seed.menus
  const validation = validateSeed(seed)
  if (!validation.valid) throw new Error(validation.errors.join("\n"))
  return seed
}

const hasExistingMenus = (databasePath: string): boolean => {
  if (!existsSync(databasePath)) return false
  const db = new Database(databasePath, { readwrite: true })
  try {
    return Boolean(
      db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_emdash_menus'"
        )
        .get() && db.query("SELECT 1 FROM _emdash_menus LIMIT 1").get()
    )
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  const databasePath = ".data/emdash.db"
  const uploadsDir = ".data/uploads"
  const seedPath = ".data/seed-demo.json"
  const base = (await Bun.file("seed/seed.json").json()) as SeedFile
  const demo = (await Bun.file("seed/seed-demo.json").json()) as SeedFile
  const seed = composeDemoSeed(base, demo, hasExistingMenus(databasePath))
  await mkdir(uploadsDir, { recursive: true })
  await writeFile(seedPath, JSON.stringify(seed))
  try {
    captureSeedBylineLocale({ seedPath, databasePath })
    const child = Bun.spawn(
      [
        "bunx",
        "emdash",
        "seed",
        seedPath,
        "--database",
        databasePath,
        "--uploads-dir",
        uploadsDir,
      ],
      { stdout: "inherit", stderr: "inherit" }
    )
    const code = await child.exited
    if (code !== 0) throw new Error(`Demo seed failed (${code})`)
    fixSeedBylineLocale({ seedPath, databasePath })
    const result = await seedExtensions({ seedPath, databasePath, uploadsDir })
    if (result.failed.length)
      throw new Error(`Demo media failed: ${result.failed.join(", ")}`)
    console.log("Demo content applied; existing entries and menus kept.")
  } finally {
    await rm(seedPath, { force: true })
  }
}

export { composeDemoSeed, hasExistingMenus }
