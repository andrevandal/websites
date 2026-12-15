import { describe, expect, it } from "bun:test"
import { PAGE_SIZE } from "./pagination"
import { batchAt, firstBatches, pageHref } from "./load-more"

const posts = (count: number) => Array.from({ length: count }, (_, i) => i)

describe("firstBatches", () => {
  it("shows the first N batches and whether another one exists", () => {
    const first = firstBatches(posts(23), 1)

    expect(first.items).toEqual(posts(PAGE_SIZE))
    expect(first.hasMore).toBe(true)

    const all = firstBatches(posts(23), 3)

    expect(all.items).toHaveLength(23)
    expect(all.hasMore).toBe(false)
  })

  it("offers no empty next batch when the posts fill the batches exactly", () => {
    expect(firstBatches(posts(PAGE_SIZE), 1).hasMore).toBe(false)
    expect(firstBatches(posts(2 * PAGE_SIZE), 2).hasMore).toBe(false)
    expect(firstBatches(posts(2 * PAGE_SIZE + 1), 2).hasMore).toBe(true)
  })

  it("shows every post when the page is past the last batch", () => {
    const past = firstBatches(posts(12), 9)

    expect(past.items).toHaveLength(12)
    expect(past.hasMore).toBe(false)
  })
})

describe("batchAt", () => {
  it("continues exactly where the page before it ends", () => {
    const all = posts(40)
    for (const page of [2, 3, 4, 5]) {
      const before = firstBatches(all, page - 1).items
      const next = batchAt(all, page)
      const upTo = firstBatches(all, page)

      expect([...before, ...next.items]).toEqual(upTo.items)
      expect(next.hasMore).toBe(upTo.hasMore)
    }
  })

  it("is empty past the last batch", () => {
    const past = batchAt(posts(PAGE_SIZE), 2)

    expect(past.items).toEqual([])
    expect(past.hasMore).toBe(false)
  })
})

describe("pageHref", () => {
  it("sets the page and keeps the other query params, such as a preview token", () => {
    const url = new URL(
      "https://x.test/categorias/a/?_preview=tok-en_1.sig&pagina=2"
    )

    expect(pageHref(url, 3)).toBe(
      "/categorias/a/?_preview=tok-en_1.sig&pagina=3"
    )
    expect(pageHref(new URL("https://x.test/categorias/a/"), 2)).toBe(
      "/categorias/a/?pagina=2"
    )
  })

  it("ends the path with a slash, as every category link does", () => {
    expect(pageHref(new URL("https://x.test/categorias/a"), 2)).toBe(
      "/categorias/a/?pagina=2"
    )
  })
})
