import { describe, expect, it } from "bun:test"
import {
  cartTotal,
  clampPickQty,
  clampQty,
  parseStored,
  reconcile,
} from "./cart"
import type { CatalogProduct } from "./types"

const product = (id: string, priceCents: number | null): CatalogProduct => ({
  id,
  name: id,
  brandId: "b",
  brand: "B",
  priceCents,
  packaging: "",
  image: null,
})
const catalog = new Map([
  ["a", product("a", 4500)],
  ["b", product("b", null)],
])

describe("clampQty", () => {
  it("keeps whole numbers from 1 to 999", () => {
    expect(clampQty(0)).toBe(1)
    expect(clampQty(2.7)).toBe(2)
    expect(clampQty(1000)).toBe(999)
    expect(clampQty("abc")).toBe(1)
    expect(clampQty(NaN)).toBe(1)
  })
})

describe("clampPickQty", () => {
  it("keeps whole numbers from 0 to 999 and reads junk as 0", () => {
    expect(clampPickQty(0)).toBe(0)
    expect(clampPickQty("3")).toBe(3)
    expect(clampPickQty(-2)).toBe(0)
    expect(clampPickQty(2.7)).toBe(2)
    expect(clampPickQty(1000)).toBe(999)
    expect(clampPickQty("")).toBe(0)
    expect(clampPickQty("abc")).toBe(0)
    expect(clampPickQty(NaN)).toBe(0)
  })
})

describe("parseStored", () => {
  it("returns an empty cart for anything that is not a cart", () => {
    for (const raw of [
      null,
      "",
      "{",
      '{"a":1}',
      '[{"id":1,"qty":"x"}]',
      "[1,null]",
    ])
      expect(parseStored(raw)).toEqual([])
  })

  it("merges duplicate ids and clamps the sum", () => {
    expect(parseStored('[{"id":"a","qty":2},{"id":"a","qty":3}]')).toEqual([
      { id: "a", qty: 5 },
    ])
    expect(parseStored('[{"id":"a","qty":600},{"id":"a","qty":600}]')).toEqual([
      { id: "a", qty: 999 },
    ])
  })
})

describe("reconcile", () => {
  it("drops products that no longer exist and counts them", () => {
    const result = reconcile(
      [
        { id: "a", qty: 1 },
        { id: "gone", qty: 2 },
      ],
      catalog
    )

    expect(result).toEqual({ lines: [{ id: "a", qty: 1 }], removed: 1 })
  })
})

describe("cartTotal", () => {
  it("sums priced lines in cents and counts the unpriced ones", () => {
    expect(
      cartTotal(
        [
          { id: "a", qty: 2 },
          { id: "b", qty: 5 },
        ],
        catalog
      )
    ).toEqual({ totalCents: 9000, unpriced: 1 })
  })

  it("is zero for an empty cart", () => {
    expect(cartTotal([], catalog)).toEqual({ totalCents: 0, unpriced: 0 })
  })
})
