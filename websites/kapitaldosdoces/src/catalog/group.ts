import type { CatalogBrand, CatalogProduct } from "./types"

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name, "pt-BR")

// One group per brand that has products: brands by order then name, products
// by name. Products whose brand is not in `brands` (unpublished or deleted)
// are left out.
const groupByBrand = (
  brands: readonly CatalogBrand[],
  products: readonly CatalogProduct[]
): { brand: CatalogBrand; products: CatalogProduct[] }[] =>
  brands
    .toSorted((a, b) => a.order - b.order || byName(a, b))
    .map(brand => ({
      brand,
      products: products.filter(p => p.brandId === brand.id).toSorted(byName),
    }))
    .filter(group => group.products.length > 0)

export { groupByBrand }
