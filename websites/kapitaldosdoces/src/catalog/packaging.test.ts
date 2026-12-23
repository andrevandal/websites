import { describe, expect, it } from "bun:test"
import { packagingText } from "./packaging"

describe("packagingText", () => {
  it("shows units, the weight of each unit and the total weight", () => {
    expect(
      packagingText({ embalagem: "pote", unidades: 30, peso_total_g: 1500 })
    ).toBe("Pote - 30 un. - 50 g cada - 1,5 kg")
    expect(
      packagingText({ embalagem: "pote", unidades: 54, peso_total_g: 1020 })
    ).toBe("Pote - 54 un. - 18,9 g cada - 1,02 kg")
  })

  it("prefers the explicit unit weight over the computed one", () => {
    expect(
      packagingText({
        embalagem: "pote",
        unidades: 20,
        peso_total_g: 1040,
        peso_unidade_g: 55,
      })
    ).toBe("Pote - 20 un. - 55 g cada - 1,04 kg")
  })

  it("shows the weight once for a single unit", () => {
    expect(
      packagingText({ embalagem: "barra", unidades: 1, peso_unidade_g: 130 })
    ).toBe("Barra - 130 g")
  })

  it("drops the parts that have no data", () => {
    expect(packagingText({ embalagem: "pote", unidades: 20 })).toBe(
      "Pote - 20 un."
    )
    expect(packagingText({ peso_total_g: 2000 })).toBe("2 kg")
    expect(packagingText({})).toBe("")
  })

  it("ignores zero and negative counts", () => {
    expect(
      packagingText({ embalagem: "pote", unidades: 0, peso_total_g: 500 })
    ).toBe("Pote - 500 g")
  })
})
