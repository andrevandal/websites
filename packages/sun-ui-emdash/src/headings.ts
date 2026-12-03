import type { PortableTextBlock } from "emdash"

// `level` is the source style; `depth` nests it under the shallowest level in
// the same post, so a post without an h1 keeps its h2s at the top of the TOC.
type Heading = {
  key: string
  id: string
  text: string
  level: 1 | 2 | 3
  depth: 0 | 1 | 2
}

type Span = { _type?: unknown; text?: unknown }

// Only span children carry rendered text; marks, images and other inline
// nodes are ignored.
const blockText = (block: PortableTextBlock): string =>
  (Array.isArray(block.children) ? block.children : [])
    .filter(
      (child): child is Span => typeof child === "object" && child !== null
    )
    .map(child =>
      child._type === "span" && typeof child.text === "string" ? child.text : ""
    )
    .join("")

// NFD-normalize, strip diacritics, lowercase, collapse non-alphanumerics to
// a single hyphen, trim leading/trailing hyphens.
const slugify = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

const levels = { h1: 1, h2: 2, h3: 3 } as const

// H1-H3 blocks get a `tocId` read by the site's heading component; repeated
// heading text gets -2, -3, ... in document order so ids stay unique within
// the body.
// shortcut: h1-h3 only, add a levels argument when a site renders h4+ anchors.
const annotateHeadingIds = (
  body: PortableTextBlock[]
): { blocks: PortableTextBlock[]; headings: Heading[] } => {
  const seen = new Map<string, number>()
  const headings: Heading[] = []
  const blocks = body.map(block => {
    if (block._type !== "block") return block
    if (block.style !== "h1" && block.style !== "h2" && block.style !== "h3")
      return block
    const text = blockText(block)
    const base = slugify(text)
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    const id = occurrence === 0 ? base : `${base}-${occurrence + 1}`
    // depth is set below, once the shallowest level is known.
    headings.push({
      key: block._key,
      id,
      text,
      level: levels[block.style],
      depth: 0,
    })
    return { ...block, tocId: id }
  })
  const top = Math.min(...headings.map(heading => heading.level))
  for (const heading of headings) {
    // Both levels are 1-3, so their difference is 0-2.
    heading.depth = (heading.level - top) as Heading["depth"]
  }
  return { blocks, headings }
}

export { annotateHeadingIds, blockText }
export type { Heading }
