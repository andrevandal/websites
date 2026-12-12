// The hero words share one cell (`.hero-word[data-word]`, one per word). Each
// word runs the same keyframes, offset by one STEP from the previous one: it
// rises in from below out of a blur, holds, then leaves upward into a blur as
// the next word comes in. Times are in seconds.
const STEP = 2.6 // one word: the hold plus the cross-fade
const FADE = 0.5 // enter and leave
const EASE = "cubic-bezier(0.23, 1, 0.32, 1)"

// Loop duration: STEP * count. Empty with fewer than two words: nothing to
// cycle through. The first word starts fully visible, so the page does not
// open on a blur.
const heroWordsCss = (count: number): string => {
  if (count < 2) return ""

  const total = STEP * count
  const percent = (seconds: number) =>
    `${Number(((seconds / total) * 100).toFixed(3))}%`
  const hidden = (y: string) =>
    `opacity: 0; translate: 0 ${y}; filter: blur(8px)`
  const shown = "opacity: 1; translate: 0 0; filter: blur(0)"
  const frame = (offset: string, declaration: string) =>
    `${offset} { ${declaration}; animation-timing-function: ${EASE} }`

  const keyframes = [
    frame("0%", hidden("40%")),
    frame(percent(FADE), shown),
    frame(percent(STEP), shown),
    `${percent(STEP + FADE)}, 100% { ${hidden("-40%")} }`,
  ]
  const delays = Array.from(
    { length: count },
    (_, i) =>
      `.hero-word[data-word="${i + 1}"] { animation-delay: ${Number((STEP * i - FADE).toFixed(3))}s }`
  )

  return [
    "@media (prefers-reduced-motion: no-preference) {",
    `.hero-word { animation: hero-word ${Number(total.toFixed(3))}s linear infinite both }`,
    ...delays,
    `@keyframes hero-word { ${keyframes.join(" ")} }`,
    "}",
  ].join("\n")
}

export { heroWordsCss }
