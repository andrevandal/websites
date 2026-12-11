// Light text on a dark background; the prose modifiers reach descendants.
const DARK_PROSE =
  "prose-headings:text-white prose-p:text-white prose-a:text-white prose-strong:text-white prose-em:text-white prose-li:text-white"

// Figma post body: 16px Geist at 1.3 on the white sheet, one blank line
// between paragraphs, semibold headings (24px h2, 20px h3).
const SHEET_PROSE =
  "prose leading-[1.3] break-words [--tw-prose-body:var(--color-gray-800)] [--tw-prose-headings:var(--color-gray-800)] [--tw-prose-bold:var(--color-gray-800)] [--tw-prose-links:var(--color-gray-800)] prose-p:my-[1.3em] prose-headings:leading-[1.3] prose-headings:font-semibold prose-headings:tracking-[-0.03em]"

const proseClass = (tone: string | null | undefined): string =>
  tone === "dark" ? `${SHEET_PROSE} ${DARK_PROSE}` : SHEET_PROSE

// The field is free text labelled hex: anything else could inject CSS.
const backgroundStyle = (
  background: string | null | undefined
): string | undefined =>
  background && /^#[\da-f]{3,8}$/i.test(background)
    ? `background-color: ${background}`
    : undefined

export { backgroundStyle, proseClass }
