import { describe, expect, test } from "bun:test"
import { splitHighlight } from "./highlight"

describe("splitHighlight", () => {
  test("marks the words between asterisks", () => {
    expect(
      splitHighlight("Faça do design sua *vantagem competitiva.*")
    ).toEqual([
      { text: "Faça do design sua ", highlight: false },
      { text: "vantagem competitiva.", highlight: true },
    ])
  })

  test("handles several highlights and text after the last one", () => {
    expect(splitHighlight("A *b* c *d* e").map(p => p.highlight)).toEqual([
      false,
      true,
      false,
      true,
      false,
    ])
  })

  test("returns plain text without asterisks, and drops an unpaired one", () => {
    expect(splitHighlight("sem destaque")).toEqual([
      { text: "sem destaque", highlight: false },
    ])
    expect(splitHighlight("um *aberto")).toEqual([
      { text: "um aberto", highlight: false },
    ])
  })
})
