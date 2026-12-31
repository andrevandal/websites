import { describe, expect, it } from "bun:test"
import { validateSeed } from "emdash/seed"
import {
  baseName,
  buildProductsSeed,
  parseProductsCsv,
} from "./build-products-seed"

const HEADER =
  "marca;produto;arquivo;unidades_por_embalagem;peso_embalagem_g;peso_por_unidade_g (calculado: peso ÷ unidades);embalagem_master;codigo_produto;ean_caixa;observacoes"

const csv = (...rows: string[]) => `\uFEFF${[HEADER, ...rows].join("\r\n")}\r\n`

const SAMPLE = csv(
  'Macedo;Molecão (pote);macedo/macedo_molecao-pote-25un.png;25;;;Caixa com 06 pcts;;;"Catálogo diz 25; rótulo diz 50."',
  "Manamel;Pé de Moça;manamel/manamel_pe-de-moca-20un-1040g.png;20;1040;52,0;Cx. 6x1;001;;Peso lido no rótulo.",
  "Manamel;Pé de Moça (pote 30un);manamel/manamel_pe-de-moca-30un-1200g.png;30;1200;40,0;Cx. 6x1;1452;;",
  "Manamel;Barra Pé de Moleque;manamel/manamel_barra-pe-de-moleque-1un-130g.png;1;;130,0;Cx. 30x1;1017;;Barra de 130g (peso da unidade).",
  "Manamel;AB (pote 10un);manamel/manamel_potes-10un-sortidos.png;10;550;55,0;Cx. 12x1;125;;",
  "Manamel;Torrone (pote 10un);manamel/manamel_potes-10un-sortidos.png;10;480;48,0;Cx. 12x1;139;;",
  "Amendolândia;Pé de Moça;amendolandia/amendolandia_pe-de-moca-20un-1020g.png;20;1020;51,0;Caixa Com 12 Potes;2;17898943302011;",
  "Amendolândia;Paçoquinha Rolha (display);amendolandia/amendolandia_pacoquinha-rolha-display-100un-1600g.png;100;1600;16,0;Caixa Com 9 Displays;418;17898943302257;Display com 100 unidades."
)

describe("parseProductsCsv", () => {
  it("reads the BOM, semicolons, quoted fields and decimal commas", () => {
    const rows = parseProductsCsv(SAMPLE)

    expect(rows).toHaveLength(8)
    expect(rows[0]).toMatchObject({
      brand: "Macedo",
      name: "Molecão (pote)",
      file: "macedo/macedo_molecao-pote-25un.png",
      units: 25,
      totalWeightG: null,
      unitWeightG: null,
      master: "Caixa com 06 pcts",
    })
    expect(rows[1]).toMatchObject({
      units: 20,
      totalWeightG: 1040,
      code: "001",
    })
  })

  it("reads the original name column when the list has one", () => {
    const [row] = parseProductsCsv(
      csv(
        "Macedo;Molecão {??} (25un/{??});a.png;25;;;Caixa com 06 pcts;;;;Molecão (pote)"
      )
    )

    expect(row?.name).toBe("Molecão (pote)")
  })

  it("keeps a weight given only per unit as the unit weight", () => {
    const [, , , bar] = parseProductsCsv(SAMPLE)

    expect(bar).toMatchObject({
      units: 1,
      totalWeightG: null,
      unitWeightG: 130,
    })
  })
})

describe("baseName", () => {
  it("drops weight, count and packaging that the fields already carry", () => {
    expect(baseName("Negobom 1kg")).toBe("Negobom")
    expect(baseName("Paçoquinha 1,800kg (caixa fechada)")).toBe("Paçoquinha")
    expect(baseName("Molecão 2kg (barra)")).toBe("Molecão")
    expect(baseName("Pé de Moleque (800g)")).toBe("Pé de Moleque")
    expect(baseName("Paçoquinha Embrulhada (caixa 102un)")).toBe(
      "Paçoquinha Embrulhada"
    )
    expect(baseName("Paçoquinha Display")).toBe("Paçoquinha")
    expect(baseName("Foundant Pingo de Leite (pote 500g)")).toBe(
      "Foundant Pingo de Leite"
    )
    expect(baseName("Barra Paçoca Caseira 2kg")).toBe("Barra Paçoca Caseira")
  })

  it("keeps a qualifier that tells two products apart", () => {
    expect(baseName("Pé de Moça (pote alto)")).toBe("Pé de Moça Alto")
    expect(baseName("Molecão (pote baixo)")).toBe("Molecão Baixo")
    expect(baseName("Pé de Moça c/ cobertura de chocolate (pote 30un)")).toBe(
      "Pé de Moça c/ cobertura de chocolate"
    )
  })

  it("keeps a weight in the middle of the name", () => {
    expect(baseName("Doce com 500g de coco")).toBe("Doce com 500g de coco")
  })
})

describe("buildProductsSeed", () => {
  const rows = parseProductsCsv(SAMPLE)
  const seed = buildProductsSeed(
    rows,
    "https://files.example/kapitaldosdoces/produtos"
  )
  const products = seed.content?.produtos ?? []
  const brands = seed.content?.marcas ?? []

  it("creates one brand per name, ordered alphabetically from 1", () => {
    expect(brands.map(b => [b.data.title, b.data.ordem])).toEqual([
      ["Amendolândia", 1],
      ["Macedo", 2],
      ["Manamel", 3],
    ])
  })

  it("creates every product inactive, unpriced and tied to its brand", () => {
    expect(products).toHaveLength(8)

    for (const product of products) {
      expect(product.data.ativo).toBe(false)
      expect(product.data.preco).toBeUndefined()
    }

    expect(products[0]?.data.marca).toBe("$ref:marca-macedo")
  })

  it("points the image at the bucket and lets products share one file", () => {
    const first = products[0]?.data.imagem as {
      $media: { url: string; filename: string; alt: string }
    }

    expect(first.$media).toEqual({
      url: "https://files.example/kapitaldosdoces/produtos/macedo_molecao-pote-25un.png",
      filename: "macedo_molecao-pote-25un.png",
      alt: "Molecão",
    })

    const shared = products.filter(p =>
      JSON.stringify(p.data.imagem).includes("manamel_potes-10un-sortidos.png")
    )

    expect(shared).toHaveLength(2)
  })

  it("stores the unit weight only when the catalogue gives it", () => {
    expect(products[3]?.data.peso_unidade_g).toBe(130)

    expect(products[3]?.data.peso_total_g).toBeUndefined()

    expect(products[1]?.data.peso_total_g).toBe(1040)

    expect(products[1]?.data.peso_unidade_g).toBeUndefined()
  })

  it("infers the packaging from the name, then from the box description", () => {
    const kinds = products.map(p => p.data.embalagem)

    // "Molecão (pote)", "Pé de Moça (pote 30un)", "Barra Pé de Moleque",
    // "Paçoquinha Rolha (display)"; the 2nd and 7th come from the box
    // description: "Cx. 6x1" is the Manamel box of pots, "Caixa Com 12 Potes"
    // says it outright.
    expect(kinds).toEqual([
      "pote",
      "pote",
      "pote",
      "barra",
      "pote",
      "pote",
      "pote",
      "display",
    ])
  })

  it("keeps only the sweet in the title", () => {
    expect(products.map(p => p.data.title)).toEqual([
      "Molecão",
      "Pé de Moça",
      "Pé de Moça",
      "Barra Pé de Moleque",
      "AB",
      "Torrone",
      "Pé de Moça",
      "Paçoquinha Rolha",
    ])
  })

  it("gives every product a unique slug and id", () => {
    expect(new Set(products.map(p => p.slug)).size).toBe(products.length)
    expect(new Set(products.map(p => p.id)).size).toBe(products.length)
  })

  it("passes the EmDash seed validator together with the structural seed", async () => {
    const base = await Bun.file(new URL("seed.json", import.meta.url)).json()
    const result = validateSeed({ ...base, content: seed.content })

    expect(result.errors).toEqual([])
    expect(result.valid).toBe(true)
  })
})
