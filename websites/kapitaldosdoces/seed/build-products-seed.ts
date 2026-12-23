#!/usr/bin/env bun
// Builds the product seed from the distributor's catalogue list.
//
//   bun seed/build-products-seed.ts <lista-de-produtos.csv> [mediaBase]
//
// Writes seed/seed-produtos.json: one brand per name and one product per row,
// every product inactive and without a price (the manufacturers' catalogues
// carry none): the customer prices and activates them in the admin. Product
// images are bucket URLs `<mediaBase>/<file name>`; rows that share a photo
// share its URL.
//
// Packaging: a keyword in the product name wins (pote, pacote, fardo, display,
// caixa, barra, espeto); otherwise the box description decides ("Potes" means
// pote, "pcts" means pacote, "Display" means display, and the Manamel form
// "Cx. 6x1" is a box of pots). Anything else stays empty.
import type { SeedFile } from "emdash/seed"

type ProductRow = {
  brand: string
  name: string
  file: string
  units: number | null
  totalWeightG: number | null
  // Only a weight the catalogue gives per unit; the site computes the rest.
  unitWeightG: number | null
  master: string
  code: string
}

type SeedEntry = NonNullable<SeedFile["content"]>[string][number]

const DEFAULT_MEDIA_BASE =
  "https://files.vandal.services/kapitaldosdoces/produtos"

const slug = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")

// Quoted fields may hold the delimiter and doubled quotes.
const splitLine = (line: string): string[] => {
  const cells: string[] = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (quoted && char === '"' && line[i + 1] === '"') {
      cell += '"'
      i += 1
    } else if (char === '"') quoted = !quoted
    else if (char === ";" && !quoted) {
      cells.push(cell)
      cell = ""
    } else cell += char
  }
  cells.push(cell)
  return cells
}

const number = (text: string | undefined): number | null => {
  const value = Number((text ?? "").trim().replace(",", "."))
  return text?.trim() && Number.isFinite(value) ? value : null
}

const parseProductsCsv = (text: string): ProductRow[] => {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter(line => line.trim())
  return lines.slice(1).map(line => {
    const [brand, name, file, units, total, unit, master, code] =
      splitLine(line)
    const totalWeightG = number(total)
    return {
      brand: brand!.trim(),
      name: name!.trim(),
      file: file!.trim(),
      units: number(units),
      totalWeightG,
      unitWeightG: totalWeightG === null ? number(unit) : null,
      master: (master ?? "").trim(),
      code: (code ?? "").trim(),
    }
  })
}

const PACKAGING_WORDS = [
  "pote",
  "pacote",
  "fardo",
  "display",
  "caixa",
  "barra",
  "espeto",
] as const

const inferPackaging = (name: string, master: string): string | undefined => {
  const lowerName = name.toLowerCase()
  const fromName = PACKAGING_WORDS.find(word =>
    new RegExp(`\\b${word}s?\\b`).test(lowerName)
  )
  if (fromName) return fromName

  const lowerMaster = master.toLowerCase()
  if (/\bpotes?\b/.test(lowerMaster)) return "pote"
  if (/\bdisplays?\b/.test(lowerMaster)) return "display"
  // No leading boundary: the catalogue writes "5pcts" without a space.
  if (/pcts\b|\bpacotes\b/.test(lowerMaster)) return "pacote"
  if (/^cx\.\s*\d+x1$/.test(lowerMaster)) return "pote"
  return undefined
}

const buildProductsSeed = (
  rows: readonly ProductRow[],
  mediaBase: string
): SeedFile => {
  const brandNames = [...new Set(rows.map(row => row.brand))].toSorted((a, b) =>
    a.localeCompare(b, "pt-BR")
  )
  const marcas: SeedEntry[] = brandNames.map((name, index) => ({
    id: `marca-${slug(name)}`,
    slug: slug(name),
    status: "published",
    data: { title: name, ordem: index + 1 },
  }))

  const usedSlugs = new Set<string>()
  const produtos: SeedEntry[] = rows.map((row, index) => {
    const base = slug(`${row.brand} ${row.name}`)
    let productSlug = base
    for (let n = 2; usedSlugs.has(productSlug); n += 1)
      productSlug = `${base}-${n}`
    usedSlugs.add(productSlug)

    const filename = row.file.split("/").pop() ?? row.file
    const embalagem = inferPackaging(row.name, row.master)
    return {
      id: `produto-${String(index + 1).padStart(3, "0")}`,
      slug: productSlug,
      status: "published",
      data: {
        title: row.name,
        marca: `$ref:marca-${slug(row.brand)}`,
        imagem: {
          $media: { url: `${mediaBase}/${filename}`, filename, alt: row.name },
        },
        ...(embalagem && { embalagem }),
        ...(row.units !== null && { unidades: row.units }),
        ...(row.totalWeightG !== null && { peso_total_g: row.totalWeightG }),
        ...(row.unitWeightG !== null && { peso_unidade_g: row.unitWeightG }),
        ...(row.master && { caixa: row.master }),
        ...(row.code && { codigo: row.code }),
        ativo: false,
      },
    }
  })

  return {
    $schema: "https://emdashcms.com/seed.schema.json",
    version: "1",
    defaultLocale: "pt-BR",
    meta: {
      name: "Kapital dos Doces produtos",
      description: "Initial products from the distributor's catalogue list",
      author: "websites",
    },
    content: { marcas, produtos },
  } as SeedFile
}

if (import.meta.main) {
  const [csvPath, mediaBase = DEFAULT_MEDIA_BASE] = Bun.argv.slice(2)
  if (!csvPath)
    throw new Error("usage: build-products-seed.ts <csv> [mediaBase]")
  const rows = parseProductsCsv(await Bun.file(csvPath).text())
  const seed = buildProductsSeed(rows, mediaBase)
  await Bun.write(
    new URL("seed-produtos.json", import.meta.url),
    `${JSON.stringify(seed, null, 2)}\n`
  )
  console.log(
    `${seed.content?.marcas?.length} brands, ${seed.content?.produtos?.length} products`
  )
}

export { buildProductsSeed, inferPackaging, parseProductsCsv }
export type { ProductRow }
