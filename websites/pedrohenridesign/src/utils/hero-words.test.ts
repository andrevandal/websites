import { describe, expect, it } from "bun:test"
import { heroWordsCss } from "./hero-words"

// The rules of one `@keyframes <name>` block (it runs to the next block).
const block = (css: string, name: string): string =>
  css.split("@keyframes ").find(part => part.startsWith(`${name} `)) ?? ""

describe("heroWordsCss", () => {
  it("fades each word in over 0.5 s, holds it to 2.6 s and fades it out", () => {
    const css = heroWordsCss(4)

    expect(css).toContain("animation: hero-word 10.4s linear infinite both")

    const frames = block(css, "hero-word")

    // 0.5 / 10.4, 2.6 / 10.4 and 3.1 / 10.4 of the loop.
    expect(frames).toContain("4.808% { opacity: 1")
    expect(frames).toContain("25% { opacity: 1")
    expect(frames).toContain("29.808%, 100% { opacity: 0; translate: 0 -40%")
  })

  it("offsets each word by one step; the first starts fully visible", () => {
    const css = heroWordsCss(3)

    expect(css).toContain('[data-word="1"] { animation-delay: -0.5s }')
    expect(css).toContain('[data-word="2"] { animation-delay: 2.1s }')
    expect(css).toContain('[data-word="3"] { animation-delay: 4.7s }')
  })

  it("scales the loop with the word count", () => {
    expect(heroWordsCss(2)).toContain("hero-word 5.2s")
    expect(heroWordsCss(8)).toContain("hero-word 20.8s")
  })

  it("animates only without reduced motion", () => {
    expect(
      heroWordsCss(2).startsWith(
        "@media (prefers-reduced-motion: no-preference)"
      )
    ).toBe(true)
  })

  it("animates only when there is more than one word", () => {
    expect(heroWordsCss(0)).toBe("")
    expect(heroWordsCss(1)).toBe("")
  })
})
