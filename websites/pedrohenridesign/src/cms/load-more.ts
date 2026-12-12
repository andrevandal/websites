import { PAGE_SIZE } from "./pagination"

type Batch<T> = { items: T[]; hasMore: boolean }

// `?pagina=N` renders batches 1..N, so a reload or a shared link shows the same
// grid the "Exibir mais" button built.
const firstBatches = <T>(items: T[], page: number): Batch<T> => ({
  items: items.slice(0, page * PAGE_SIZE),
  hasMore: items.length > page * PAGE_SIZE,
})

// The fragment behind that button: batch N alone.
const batchAt = <T>(items: T[], page: number): Batch<T> => ({
  items: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
  hasMore: items.length > page * PAGE_SIZE,
})

// Same path and query with `pagina` replaced; the other params (a preview
// token) must survive, or the next batch would not show a draft category.
const pageHref = (url: URL, page: number): string => {
  const next = new URL(url)
  next.searchParams.set("pagina", String(page))
  return `${next.pathname.replace(/\/+$/, "")}/${next.search}`
}

export { batchAt, firstBatches, pageHref }
