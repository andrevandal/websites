import { z } from "astro/zod"

// Posts fetched per category; pages past it would be empty.
const PER_CATEGORY_LIMIT = 100
const PAGE_SIZE = 9
const MAX_PAGES = Math.ceil(PER_CATEGORY_LIMIT / PAGE_SIZE)

const pageSchema = z.coerce.number().int().min(1).max(MAX_PAGES)

// `?pagina=N` renders the first N * PAGE_SIZE posts, so a reload or a shared
// link shows the same grid. Anything invalid reads as the first page.
const parsePage = (value: string | null): number => {
  const parsed = pageSchema.safeParse(value)
  return parsed.success ? parsed.data : 1
}

export { MAX_PAGES, PAGE_SIZE, PER_CATEGORY_LIMIT, parsePage }
