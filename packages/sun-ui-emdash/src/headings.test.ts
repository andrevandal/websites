import { describe, expect, it } from "bun:test"
import type { PortableTextBlock } from "emdash"
import { annotateHeadingIds, blockText } from "./headings"

const block = (
  key: string,
  text: string,
  style: string
): PortableTextBlock => ({
  _type: "block",
  _key: key,
  style,
  children: [{ _type: "span", _key: `${key}-s`, text, marks: [] }],
})

describe("annotateHeadingIds", () => {
  it("collects h1-h3 blocks in document order and tags them with tocId", () => {
    const body = [
      block("p1", "Intro", "normal"),
      block("a", "Parte um", "h1"),
      block("b", "Primeira secao", "h2"),
      block("c", "Subsecao", "h3"),
      block("d", "Fora", "h4"),
    ]
    const { blocks, headings } = annotateHeadingIds(body)

    expect(headings).toEqual([
      { key: "a", id: "parte-um", text: "Parte um", level: 1, depth: 0 },
      {
        key: "b",
        id: "primeira-secao",
        text: "Primeira secao",
        level: 2,
        depth: 1,
      },
      { key: "c", id: "subsecao", text: "Subsecao", level: 3, depth: 2 },
    ])
    expect(blocks.map(b => b.tocId)).toEqual([
      undefined,
      "parte-um",
      "primeira-secao",
      "subsecao",
      undefined,
    ])
    expect(blocks[0]).toBe(body[0])
    expect(blocks[4]).toBe(body[4])
  })

  it("nests relative to the shallowest level in the post", () => {
    const depths = (styles: string[]) =>
      annotateHeadingIds(
        styles.map((style, i) => block(`k${i}`, `T${i}`, style))
      ).headings.map(h => h.depth)

    expect(depths(["h2", "h3", "h2"])).toEqual([0, 1, 0])
    expect(depths(["h1", "h2", "h3"])).toEqual([0, 1, 2])
    expect(depths(["h3", "h3"])).toEqual([0, 0])
    // An h1 later in the body still moves the earlier h2 one level down.
    expect(depths(["h2", "h1"])).toEqual([1, 0])
  })

  it("dedupes repeated heading text with -2, -3 across levels", () => {
    const { headings } = annotateHeadingIds([
      block("a", "Introducao", "h1"),
      block("b", "Introducao", "h2"),
      block("c", "Introducao", "h3"),
    ])

    expect(headings.map(h => h.id)).toEqual([
      "introducao",
      "introducao-2",
      "introducao-3",
    ])
  })

  it("strips accents and punctuation when slugifying", () => {
    const { headings } = annotateHeadingIds([
      block("a", "O porquê mudou, e isso é um presente", "h2"),
    ])

    expect(headings[0]?.id).toBe("o-porque-mudou-e-isso-e-um-presente")
  })

  it("ignores h4-h6 and non-block nodes even with a heading style", () => {
    const image = {
      _type: "image",
      _key: "i",
      style: "h2",
    } as PortableTextBlock
    const { blocks, headings } = annotateHeadingIds([
      image,
      block("a", "Quatro", "h4"),
      block("b", "Cinco", "h5"),
      block("c", "Seis", "h6"),
    ])

    expect(headings).toEqual([])
    expect(blocks.some(b => "tocId" in b)).toBe(false)
  })
})

describe("blockText", () => {
  it("joins span text and ignores other inline nodes", () => {
    expect(
      blockText({
        _type: "block",
        _key: "p",
        children: [
          { _type: "span", _key: "s1", text: "um ", marks: [] },
          { _type: "image", _key: "i" },
          { _type: "span", _key: "s2", text: "dois", marks: [] },
        ],
      })
    ).toBe("um dois")
  })
})
