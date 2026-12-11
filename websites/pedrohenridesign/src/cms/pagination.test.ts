import { describe, expect, it } from "bun:test"
import {
  MAX_PAGES,
  PAGE_SIZE,
  PER_CATEGORY_LIMIT,
  parsePage,
} from "./pagination"

describe("parsePage", () => {
  it("reads page numbers up to MAX_PAGES", () => {
    expect(parsePage("1")).toBe(1)
    expect(parsePage("2")).toBe(2)
    expect(parsePage(String(MAX_PAGES))).toBe(MAX_PAGES)
  })

  it("reads anything else as the first page", () => {
    const invalid = [
      null,
      "",
      "0",
      "-1",
      "1.5",
      "abc",
      "2abc",
      String(MAX_PAGES + 1),
    ]
    for (const value of invalid) expect(parsePage(value)).toBe(1)
  })
})

describe("MAX_PAGES", () => {
  it("reaches every fetched post and no empty page", () => {
    expect(MAX_PAGES * PAGE_SIZE).toBeGreaterThanOrEqual(PER_CATEGORY_LIMIT)
    expect((MAX_PAGES - 1) * PAGE_SIZE).toBeLessThan(PER_CATEGORY_LIMIT)
  })
})
