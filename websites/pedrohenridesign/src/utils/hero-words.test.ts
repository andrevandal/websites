import { describe, expect, it } from "bun:test"
import { heroWordsCss } from "./hero-words"

// The rules of one `@keyframes <name>` block (it runs to the next block).
const block = (css: string, name: string): string =>
  css.split("@keyframes ").find(part => part.startsWith(`${name} `)) ?? ""

describe("heroWordsCss", () => {
  // Figma get_motion_context, node 2701:6120 (four words, 10.3 s loop).
  it("matches the Figma timeline for four words", () => {
    const css = heroWordsCss(4)
    expect(css).toContain("animation: hero-slide 10.3s linear infinite")

    const offsets = [
      ...block(css, "hero-slide").matchAll(/(?<offset>[\d.]+)%/g),
    ]
      .map(match => Number(match.groups?.offset))
      .filter(offset => offset > 0 && offset < 100)
    const figma = [9.7, 11.65, 31.068, 33.01, 52.427, 54.369, 73.786, 75.728]
    expect([...new Set(offsets)]).toHaveLength(figma.length)
    for (const [i, offset] of [...new Set(offsets)].entries())
      expect(offset).toBeCloseTo(figma[i]!, 1)
  })

  it("moves the column one line per word and returns to the first", () => {
    const slide = block(heroWordsCss(3), "hero-slide")
    expect(slide).toContain("translate: 0 -1em")
    expect(slide).toContain("translate: 0 -2em")
    expect(slide).not.toContain("translate: 0 -3em")
    expect(slide).toContain("100% { translate: 0 0 }")
  })

  it("scales the loop with the word count", () => {
    expect(heroWordsCss(2)).toContain("hero-slide 5.9s")
    expect(heroWordsCss(8)).toContain("hero-slide 19.1s")
  })

  it("animates only when there is more than one word", () => {
    expect(heroWordsCss(0)).toBe("")
    expect(heroWordsCss(1)).toBe("")
  })
})
