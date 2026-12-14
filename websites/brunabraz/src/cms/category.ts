import { getTaxonomyTerms } from "emdash"
import type { TaxonomyTerm } from "emdash"

type CategoryMatch = { term: TaxonomyTerm; parent: TaxonomyTerm | undefined }

// Counts include only published, visible entries. Keep an ancestor when any
// descendant has posts, without mutating EmDash's cached taxonomy tree.
const visibleCategories = (terms: TaxonomyTerm[]): TaxonomyTerm[] =>
  terms.flatMap(term => {
    const children = visibleCategories(term.children)
    return (term.count ?? 0) > 0 || children.length > 0
      ? [{ ...term, children }]
      : []
  })

const loadVisibleCategories = async (): Promise<TaxonomyTerm[]> =>
  visibleCategories(await getTaxonomyTerms("category", { includeCounts: true }))

// Category links include all descendants, not just immediate children.
const categoryScope = (term: TaxonomyTerm): string[] => [
  term.slug,
  ...term.children.flatMap(categoryScope),
]

// A Category page's SEO comes from the Category itself; its share image is
// the site's default.
const categorySeo = (term: TaxonomyTerm, siteName: string) => ({
  title: `${term.label} | ${siteName}`,
  description: term.description ?? "",
})

const walk = (
  terms: TaxonomyTerm[],
  predicate: (term: TaxonomyTerm) => boolean,
  parent?: TaxonomyTerm
): CategoryMatch | undefined => {
  for (const term of terms) {
    if (predicate(term)) return { term, parent }
    const found = walk(term.children, predicate, term)
    if (found) return found
  }
  return undefined
}

// Finds a Category by slug in the term tree, with its parent Category when it
// is a Subcategory (falling back to `parentId` if the list is flat).
const findCategory = (
  terms: TaxonomyTerm[],
  slug: string
): CategoryMatch | undefined => {
  const match = walk(terms, term => term.slug === slug)
  if (!match || match.parent || !match.term.parentId) return match
  const { parentId } = match.term
  return {
    term: match.term,
    parent: walk(terms, term => term.id === parentId)?.term,
  }
}

export {
  categoryScope,
  categorySeo,
  findCategory,
  visibleCategories,
  loadVisibleCategories,
}
export type { CategoryMatch }
