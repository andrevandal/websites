import { describe, expect, it } from "bun:test"
import { MAX_ENCODED_MESSAGE, buildOrderMessage, whatsappUrl } from "./whatsapp"
import type { CatalogProduct } from "./types"

const product = (
  id: string,
  name: string,
  brand: string,
  priceCents: number | null
): CatalogProduct => ({
  id,
  name,
  brandId: brand,
  brand,
  priceCents,
  packaging: "",
  image: null,
})
const catalog = new Map([
  ["a", product("a", "Bombom Serenata de Amor", "Garoto", 4500)],
  ["b", product("b", "Paçoca Rolha", "Amendolândia", null)],
])

describe("buildOrderMessage", () => {
  it("lists each item with its unit price and an estimated total", () => {
    expect(
      buildOrderMessage(
        [
          { id: "a", qty: 2 },
          { id: "b", qty: 5 },
        ],
        catalog
      )
    ).toBe(
      [
        "Olá! Quero fazer um pedido:",
        "2x Bombom Serenata de Amor (Garoto) - R$ 45,00",
        "5x Paçoca Rolha (Amendolândia) - preço a consultar",
        "Total estimado: R$ 90,00",
      ].join("\n")
    )
  })

  it("omits the total when no item has a price", () => {
    expect(buildOrderMessage([{ id: "b", qty: 1 }], catalog)).toBe(
      [
        "Olá! Quero fazer um pedido:",
        "1x Paçoca Rolha (Amendolândia) - preço a consultar",
      ].join("\n")
    )
  })

  it("skips lines whose product is gone", () => {
    expect(buildOrderMessage([{ id: "zzz", qty: 1 }], catalog)).toBe(
      "Olá! Quero fazer um pedido:"
    )
  })
})

describe("whatsappUrl", () => {
  it("encodes accents, ampersands, hashes, percent signs and newlines", () => {
    const { url, tooLong } = whatsappUrl("5511999999999", "Olá & #1 100%\nok")

    expect(tooLong).toBe(false)
    expect(url).toBe(
      "https://wa.me/5511999999999?text=Ol%C3%A1%20%26%20%231%20100%25%0Aok"
    )
  })

  it("drops the text and flags a message over the limit", () => {
    const result = whatsappUrl("5511999999999", "á".repeat(MAX_ENCODED_MESSAGE))

    expect(result).toEqual({
      url: "https://wa.me/5511999999999",
      tooLong: true,
    })
  })

  it("keeps only the digits of the number", () => {
    expect(whatsappUrl("+55 (11) 99999-9999", "oi").url).toStartWith(
      "https://wa.me/5511999999999?"
    )
  })
})
