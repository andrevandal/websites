import {
  getEmDashCollection,
  getEmDashEntry,
  getEmDashReferences,
} from "emdash"
import { mediaSource } from "@vandal-websites/sun-ui-emdash"
import type { MediaContext } from "@vandal-websites/sun-ui-emdash"
import type { Marca, Produto } from "../../emdash-env"
import { toCents } from "../catalog/money"
import { packagingText, productNames } from "../catalog/packaging"
import type { CatalogBrand, CatalogProduct } from "../catalog/types"

const PAGE_SIZE = 100

// Entry `id` is the route slug; `data.id` is the database id.
type Entry<T> = { id: string; data: T }

// A brand's products: the first page rides on the entry, the rest by cursor.
// A product points at its brand (a reference), so reading from the brand side
// takes one query per brand instead of one per product.
const brandProducts = async (
  brand: Entry<Marca>
): Promise<Entry<Produto>[]> => {
  const { entry, error } = await getEmDashEntry("marcas", brand.id, {
    references: { produtos: { limit: PAGE_SIZE } },
  })
  if (error) throw error

  const first = entry?.references?.produtos
  const products = [...(first?.entries ?? [])]
  let cursor = first?.nextCursor
  while (cursor) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each cursor comes from the previous page
    const next = await getEmDashReferences<Produto>(
      "marcas",
      brand.data.id,
      "produtos",
      { cursor, limit: PAGE_SIZE }
    )
    if (next.error) throw next.error
    products.push(...next.entries)
    cursor = next.nextCursor
  }
  return products
}

const toProduct = (
  entry: Entry<Produto>,
  brand: Entry<Marca>,
  page: MediaContext,
  name: string
): CatalogProduct => ({
  id: entry.data.id,
  name,
  brandId: brand.data.id,
  brand: brand.data.title,
  priceCents: toCents(entry.data.preco),
  packaging: packagingText(entry.data),
  image: entry.data.imagem ? mediaSource(entry.data.imagem, page) : null,
})

// Published brands and their published, active products.
const loadCatalog = async (
  page: MediaContext
): Promise<{ brands: CatalogBrand[]; products: CatalogProduct[] }> => {
  const { entries, error } = await getEmDashCollection("marcas", {
    status: "published",
  })
  if (error) throw error

  const lists = await Promise.all(
    entries.map(async brand => ({
      brand,
      products: await brandProducts(brand),
    }))
  )
  return {
    brands: entries.map(({ data }) => ({
      id: data.id,
      name: data.title,
      order: data.ordem,
    })),
    products: lists.flatMap(({ brand, products }) => {
      const active = products.filter(
        p => p.data.status === "published" && p.data.ativo !== false
      )
      // The title is the sweet alone; weight and units come from the fields.
      const names = productNames(active.map(p => p.data))
      return active.map((p, index) => toProduct(p, brand, page, names[index]!))
    }),
  }
}

export { loadCatalog }
