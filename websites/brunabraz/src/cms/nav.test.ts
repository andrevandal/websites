import { describe, expect, it } from "bun:test"
import { splitNavCategories, toCategoryLink, toMenuLink } from "./nav"
import { visibleCategories } from "./category"
import type { MenuItem, TaxonomyTerm } from "emdash"

const createTerm = (
  id: string,
  name: string,
  slug: string,
  children: TaxonomyTerm[] = []
): TaxonomyTerm => ({
  id,
  name,
  slug,
  label: name,
  children,
  locale: "pt-BR",
  translationGroup: null,
})

describe("splitNavCategories", () => {
  it("splits 6 top-level terms into nav (4) and more (2) in order", () => {
    const terms = [
      createTerm("1", "Linguistics", "linguistics"),
      createTerm("2", "Narratives", "narratives"),
      createTerm("3", "Culture", "culture"),
      createTerm("4", "The English Language", "the-english-language"),
      createTerm("5", "Teaching", "teaching"),
      createTerm("6", "Travel", "travel"),
    ]

    const result = splitNavCategories(terms)

    expect(result.nav).toHaveLength(4)
    expect(result.more).toHaveLength(2)
    expect(result.nav[0]!.slug).toBe("linguistics")
    expect(result.nav[1]!.slug).toBe("narratives")
    expect(result.nav[2]!.slug).toBe("culture")
    expect(result.nav[3]!.slug).toBe("the-english-language")
    expect(result.more[0]!.slug).toBe("teaching")
    expect(result.more[1]!.slug).toBe("travel")
  })

  it("puts all 4 top-level terms in nav with empty more", () => {
    const terms = [
      createTerm("1", "Linguistics", "linguistics"),
      createTerm("2", "Narratives", "narratives"),
      createTerm("3", "Culture", "culture"),
      createTerm("4", "The English Language", "the-english-language"),
    ]

    const result = splitNavCategories(terms)

    expect(result.nav).toHaveLength(4)
    expect(result.more).toHaveLength(0)
    expect(result.nav[0]!.slug).toBe("linguistics")
    expect(result.nav[3]!.slug).toBe("the-english-language")
  })

  it("returns both empty for zero terms", () => {
    const terms: TaxonomyTerm[] = []

    const result = splitNavCategories(terms)

    expect(result.nav).toHaveLength(0)
    expect(result.more).toHaveLength(0)
  })
})

it("filters unused terms before the four-category overflow split", () => {
  const terms = Array.from({ length: 7 }, (_, i) => ({
    ...createTerm(String(i), `Category ${i}`, `category-${i}`),
    count: i < 2 ? 0 : 1,
  }))
  const result = splitNavCategories(visibleCategories(terms))

  expect(result.nav.map(t => t.slug)).toEqual([
    "category-2",
    "category-3",
    "category-4",
    "category-5",
  ])
  expect(result.more.map(t => t.slug)).toEqual(["category-6"])
})

describe("toCategoryLink", () => {
  it("maps a term and its children to category links", () => {
    const term = createTerm("1", "Linguistics", "linguistics", [
      createTerm("2", "Phonetics", "phonetics"),
    ])

    expect(toCategoryLink(term)).toEqual({
      id: "1",
      label: "Linguistics",
      href: "/blog/categoria/linguistics",
      children: [
        {
          id: "2",
          label: "Phonetics",
          href: "/blog/categoria/phonetics",
          children: [],
        },
      ],
    })
  })
})

describe("blog menu from the CMS", () => {
  const item = (n: number, children: MenuItem[] = []): MenuItem => ({
    id: String(n),
    label: `Item ${n}`,
    url: `/blog/categoria/item-${n}`,
    children,
  })

  it.each([0, 1, 2, 3, 4, 5, 9])(
    "splits %i picked categories into the bar and Mais",
    count => {
      const { nav, more } = splitNavCategories(
        Array.from({ length: count }, (_, i) => item(i))
      )

      expect(nav).toHaveLength(Math.min(count, 4))
      expect(more).toHaveLength(Math.max(count - 4, 0))
    }
  )

  it("keeps children, urls and target for dropdowns", () => {
    expect(toMenuLink({ ...item(1, [item(2)]), target: "_blank" })).toEqual({
      id: "1",
      label: "Item 1",
      href: "/blog/categoria/item-1",
      target: "_blank",
      children: [
        {
          id: "2",
          label: "Item 2",
          href: "/blog/categoria/item-2",
          target: undefined,
          children: [],
        },
      ],
    })
  })
})
