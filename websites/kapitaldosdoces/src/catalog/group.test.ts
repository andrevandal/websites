import { describe, expect, it } from "bun:test"
import { groupByBrand } from "./group"
import type { CatalogBrand, CatalogProduct } from "./types"

const brand = (id: string, name: string, order: number): CatalogBrand => ({
  id,
  name,
  order,
})
const product = (
  id: string,
  name: string,
  brandId: string
): CatalogProduct => ({
  id,
  name,
  brandId,
  brand: brandId,
  priceCents: null,
  packaging: "",
  image: null,
})

describe("groupByBrand", () => {
  const brands = [
    brand("b", "Beta", 2),
    brand("a", "Alfa", 2),
    brand("c", "Zeta", 1),
  ]

  it("orders brands by order, then name, and products by name", () => {
    const groups = groupByBrand(brands, [
      product("1", "Paçoca", "a"),
      product("2", "Bala", "a"),
      product("3", "Pé de moça", "b"),
      product("4", "Cocada", "c"),
    ])

    expect(groups.map(g => g.brand.id)).toEqual(["c", "a", "b"])
    expect(groups[1]?.products.map(p => p.name)).toEqual(["Bala", "Paçoca"])
  })

  it("sorts accented names the Portuguese way", () => {
    const [group] = groupByBrand(brands, [
      product("1", "Zebra", "a"),
      product("2", "Éclair", "a"),
      product("3", "Doce", "a"),
    ])

    expect(group?.products.map(p => p.name)).toEqual([
      "Doce",
      "Éclair",
      "Zebra",
    ])
  })

  it("omits brands without products and products without a known brand", () => {
    const groups = groupByBrand(brands, [
      product("1", "Paçoca", "a"),
      product("2", "Órfão", "missing"),
    ])

    expect(groups.map(g => g.brand.id)).toEqual(["a"])
    expect(groups[0]?.products).toHaveLength(1)
  })

  it("returns nothing for an empty catalogue", () => {
    expect(groupByBrand([], [])).toEqual([])
    expect(groupByBrand(brands, [])).toEqual([])
  })
})
