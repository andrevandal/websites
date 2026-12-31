import type { CatalogProduct } from "./types"

type CartLine = { id: string; qty: number }
type Catalog = ReadonlyMap<string, CatalogProduct>

const MIN_QTY = 1
const MAX_QTY = 999

const clampQty = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return MIN_QTY
  return Math.min(MAX_QTY, Math.max(MIN_QTY, Math.floor(n)))
}

// The quantity box on a catalog card starts at 0, so it also allows 0.
const clampPickQty = (value: unknown): number => {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(MAX_QTY, Math.max(0, Math.floor(n)))
}

// Reads the stored cart. Anything that is not a list of {id, qty} lines is an
// empty cart; duplicate ids merge.
const parseStored = (raw: string | null): CartLine[] => {
  if (!raw) return []
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(data)) return []

  const merged = new Map<string, number>()
  for (const line of data) {
    if (typeof line !== "object" || line === null) continue
    const { id, qty } = line as Record<string, unknown>
    if (typeof id !== "string" || !id) continue
    if (typeof qty !== "number" || !Number.isFinite(qty)) continue
    merged.set(id, Math.min(MAX_QTY, (merged.get(id) ?? 0) + clampQty(qty)))
  }
  return [...merged].map(([id, qty]) => ({ id, qty }))
}

// Drops lines whose product left the catalogue (deleted, hidden, unpublished).
const reconcile = (
  lines: readonly CartLine[],
  products: Catalog
): { lines: CartLine[]; removed: number } => {
  const kept = lines.filter(line => products.has(line.id))
  return { lines: kept, removed: lines.length - kept.length }
}

const cartTotal = (
  lines: readonly CartLine[],
  products: Catalog
): { totalCents: number; unpriced: number } => {
  let totalCents = 0
  let unpriced = 0
  for (const line of lines) {
    const cents = products.get(line.id)?.priceCents
    if (cents == null) unpriced += 1
    else totalCents += cents * line.qty
  }
  return { totalCents, unpriced }
}

export { cartTotal, clampPickQty, clampQty, parseStored, reconcile }
export type { CartLine, Catalog }
