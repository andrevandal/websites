import { describe, expect, it } from "bun:test"
import { packagingText, productName, productNames } from "./packaging"

describe("productNames", () => {
  const rolha = { title: "Paçoquinha", unidades: 50, peso_total_g: 900 }

  it("adds the presentation only when two products would read the same", () => {
    expect(
      productNames([
        { ...rolha, embalagem: "display" },
        { ...rolha, embalagem: "pote" },
        { title: "Molecão", embalagem: "pote", unidades: 25 },
      ])
    ).toEqual([
      "Paçoquinha Display 900g (50un/18g)",
      "Paçoquinha Pote 900g (50un/18g)",
      "Molecão {??} (25un/{??})",
    ])
  })

  it("leaves a name alone when the other product differs in weight or units", () => {
    expect(
      productNames([
        { ...rolha, embalagem: "display" },
        { ...rolha, embalagem: "pote", peso_total_g: 800 },
      ])
    ).toEqual(["Paçoquinha 900g (50un/18g)", "Paçoquinha 800g (50un/16g)"])
  })

  it("does not add it when the twins share the same presentation", () => {
    expect(
      productNames([
        { ...rolha, embalagem: "pote" },
        { ...rolha, embalagem: "pote" },
      ])
    ).toEqual(["Paçoquinha 900g (50un/18g)", "Paçoquinha 900g (50un/18g)"])
  })
})

describe("productName", () => {
  it("writes the sweet, the total weight and the units with their weight", () => {
    expect(
      productName("Paçocão Caseiro", { unidades: 30, peso_total_g: 1200 })
    ).toBe("Paçocão Caseiro 1,2kg (30un/40g)")
    expect(productName("Negobom", { unidades: 50, peso_total_g: 600 })).toBe(
      "Negobom 600g (50un/12g)"
    )
  })

  it("prefers the explicit unit weight over the computed one", () => {
    expect(
      productName("Pé de Moça", {
        unidades: 20,
        peso_total_g: 1040,
        peso_unidade_g: 55,
      })
    ).toBe("Pé de Moça 1,04kg (20un/55g)")
  })

  it("derives the total from the units and the unit weight", () => {
    expect(
      productName("Paçoca no Espeto", { unidades: 35, peso_unidade_g: 90 })
    ).toBe("Paçoca no Espeto 3,15kg (35un/90g)")
  })

  it("marks every missing piece with {??}", () => {
    expect(productName("Molecão", { unidades: 25 })).toBe(
      "Molecão {??} (25un/{??})"
    )
    expect(productName("Bolacha", { peso_total_g: 400 })).toBe(
      "Bolacha 400g ({??}un/{??})"
    )
    expect(productName("Torrone", {})).toBe("Torrone {??} ({??}un/{??})")
  })

  it("treats zero and negative counts as missing", () => {
    expect(productName("Doce", { unidades: 0, peso_total_g: 500 })).toBe(
      "Doce 500g ({??}un/{??})"
    )
  })

  it("marks a product sold by the unit with (unidade)", () => {
    expect(
      productName("Barra Pé de Moleque", { unidades: 1, peso_unidade_g: 130 })
    ).toBe("Barra Pé de Moleque 130g (unidade)")
    expect(
      productName("Barra Paçoca", { unidades: 1, peso_total_g: 2000 })
    ).toBe("Barra Paçoca 2kg (unidade)")
    expect(productName("Barra", { unidades: 1 })).toBe("Barra {??} (unidade)")
  })
})

describe("packagingText", () => {
  it("describes the packaging, its weight and what it holds", () => {
    expect(
      packagingText({ embalagem: "pote", unidades: 30, peso_total_g: 1200 })
    ).toBe("Pote de 1,2kg contendo 30 unidades de 40g")
    expect(
      packagingText({ embalagem: "pote", unidades: 54, peso_total_g: 1020 })
    ).toBe("Pote de 1,02kg contendo 54 unidades de 18,9g")
  })

  it("prefers the explicit unit weight over the computed one", () => {
    expect(
      packagingText({
        embalagem: "pote",
        unidades: 20,
        peso_total_g: 1040,
        peso_unidade_g: 55,
      })
    ).toBe("Pote de 1,04kg contendo 20 unidades de 55g")
  })

  it("names the weight once for a single unit", () => {
    expect(
      packagingText({ embalagem: "barra", unidades: 1, peso_unidade_g: 130 })
    ).toBe("Barra de 130g")
  })

  it("marks every missing piece with {??}", () => {
    expect(packagingText({ embalagem: "pote", unidades: 20 })).toBe(
      "Pote de {??} contendo 20 unidades de {??}"
    )
    expect(packagingText({ embalagem: "pote", peso_total_g: 1050 })).toBe(
      "Pote de 1,05kg contendo {??} unidades de {??}"
    )
    expect(packagingText({})).toBe(
      "Embalagem de {??} contendo {??} unidades de {??}"
    )
  })
})
