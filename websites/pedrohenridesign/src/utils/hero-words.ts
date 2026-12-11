// Figma "Hero/Word Transition" (node 2701:6120). The words stack in a column
// one line tall (`.hero-track`, one `.hero-word[data-word]` per line). Each
// step slides the column up a line and cross-fades the words; after the last
// word the column slides back to the first. Times are in seconds.
const LEAD = 1 // first word alone before the first slide
const STEP = 2.2 // one word: 2 s hold + the slide
const SLIDE = 0.2
const TAIL = 2.5 // first word again after the return slide
const EASE = "cubic-bezier(0.7, -0.4, 0.4, 1.4)"

// Loop duration: LEAD + STEP * (count - 1) + SLIDE + TAIL = 2.2 * count + 1.5.
// Empty with fewer than two words: nothing to cycle through.
const heroWordsCss = (count: number): string => {
  if (count < 2) return ""

  const total = LEAD + STEP * (count - 1) + SLIDE + TAIL
  const percent = (seconds: number) =>
    `${Number(((seconds / total) * 100).toFixed(3))}%`
  // Slide `k` carries word `k` out (the last slide is the return to word 1).
  const slideStart = (k: number) => percent(LEAD + STEP * (k - 1))
  const slideEnd = (k: number) => percent(LEAD + STEP * (k - 1) + SLIDE)
  const to = (offsets: string, declaration: string) =>
    `${offsets} { ${declaration}; animation-timing-function: ${EASE} }`
  const lines = Array.from({ length: count }, (_, i) => i + 1)

  const slide = [
    to(`0%, ${slideStart(1)}`, "translate: 0 0"),
    ...lines
      .slice(0, -1)
      .map(k =>
        to(`${slideEnd(k)}, ${slideStart(k + 1)}`, `translate: 0 -${k}em`)
      ),
    `${slideEnd(count)}, 100% { translate: 0 0 }`,
  ]

  // Word 1 is visible at the loop's ends, every other word between the slide
  // that brings it in and the one that takes it out.
  const fade = (word: number) =>
    word === 1
      ? [
          to(`0%, ${slideStart(1)}`, "opacity: 1"),
          to(`${slideEnd(1)}, ${slideStart(count)}`, "opacity: 0"),
          `${slideEnd(count)}, 100% { opacity: 1 }`,
        ]
      : [
          to(`0%, ${slideStart(word - 1)}`, "opacity: 0"),
          to(`${slideEnd(word - 1)}, ${slideStart(word)}`, "opacity: 1"),
          `${slideEnd(word)}, 100% { opacity: 0 }`,
        ]

  const duration = `${Number(total.toFixed(3))}s linear infinite`
  return [
    "@media (prefers-reduced-motion: no-preference) {",
    `.hero-track { animation: hero-slide ${duration} }`,
    ...lines.map(
      k =>
        `.hero-word[data-word="${k}"] { animation: hero-word-${k} ${duration} }`
    ),
    `@keyframes hero-slide { ${slide.join(" ")} }`,
    ...lines.map(k => `@keyframes hero-word-${k} { ${fade(k).join(" ")} }`),
    "}",
  ].join("\n")
}

export { heroWordsCss }
