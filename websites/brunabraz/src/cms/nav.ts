import { getEmDashCollection, getMenu } from "emdash"
import type { MenuItem, TaxonomyTerm } from "emdash"
import { loadVisibleCategories } from "./category"

type NavLink = {
  id: string
  label: string
  href: string
  target?: string
  children: NavLink[]
}

// The first four top-level items sit in the bar; the rest go under "Mais".
const splitNavCategories = <T>(topLevel: T[]): { nav: T[]; more: T[] } => ({
  nav: topLevel.slice(0, 4),
  more: topLevel.slice(4),
})

const toCategoryLink = (term: TaxonomyTerm): NavLink => ({
  id: term.id,
  label: term.label,
  href: `/blog/categoria/${term.slug}`,
  children: term.children.map(toCategoryLink),
})

const toMenuLink = (item: MenuItem): NavLink => ({
  id: item.id,
  label: item.label,
  href: item.url,
  target: item.target,
  children: item.children.map(toMenuLink),
})

const loadSiteNavigation = async (): Promise<NavLink[]> =>
  ((await getMenu("primary"))?.items ?? []).map(item => ({
    id: item.id,
    label: item.label,
    href: item.url,
    target: item.target,
    children: [],
  }))

// A CMS menu named "blog" lets editors pick which categories show, how many
// and in what order (0 to any number). Without that menu, every category with
// published posts shows.
const loadBlogNavigation = async (): Promise<{
  links: NavLink[]
  more: NavLink[]
}> => {
  // A blog with no published posts has no category links, picked or not.
  const published = await getEmDashCollection("posts", {
    status: "published",
    limit: 1,
  })
  if (published.error) throw published.error
  if (published.entries.length === 0) return { links: [], more: [] }
  const menu = await getMenu("blog")
  if (menu) {
    const { nav, more } = splitNavCategories(menu.items)
    return { links: nav.map(toMenuLink), more: more.map(toMenuLink) }
  }
  const terms = await loadVisibleCategories()
  const { nav, more } = splitNavCategories(terms.filter(t => !t.parentId))
  return { links: nav.map(toCategoryLink), more: more.map(toCategoryLink) }
}

export {
  splitNavCategories,
  toCategoryLink,
  toMenuLink,
  loadSiteNavigation,
  loadBlogNavigation,
}
export type { NavLink }
