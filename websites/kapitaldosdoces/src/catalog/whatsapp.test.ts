import { describe, expect, it } from "bun:test"
import {
  MAX_WHATSAPP_URL_LENGTH,
  buildOrderMessage,
  whatsappChatUrl,
  whatsappUrl,
} from "./whatsapp"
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
        "*Olá! Quero fazer um pedido:*",
        "",
        "2x Bombom Serenata de Amor (Garoto) - R$ 45,00",
        "5x Paçoca Rolha (Amendolândia) - preço a consultar",
        "",
        "*Total estimado:* R$ 90,00",
      ].join("\n")
    )
  })

  it("omits the total when no item has a price", () => {
    expect(buildOrderMessage([{ id: "b", qty: 1 }], catalog)).toBe(
      [
        "*Olá! Quero fazer um pedido:*",
        "",
        "1x Paçoca Rolha (Amendolândia) - preço a consultar",
      ].join("\n")
    )
  })

  it("skips lines whose product is gone", () => {
    expect(buildOrderMessage([{ id: "zzz", qty: 1 }], catalog)).toBe(
      "*Olá! Quero fazer um pedido:*"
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

  it("flags an order only when the whole encoded URL passes the limit", () => {
    const prefix = "https://wa.me/5511999999999?text=".length
    const atLimit = whatsappUrl(
      "5511999999999",
      "a".repeat(MAX_WHATSAPP_URL_LENGTH - prefix)
    )
    const over = whatsappUrl(
      "5511999999999",
      "a".repeat(MAX_WHATSAPP_URL_LENGTH - prefix + 1)
    )

    expect(atLimit.url.length).toBe(MAX_WHATSAPP_URL_LENGTH)
    expect(atLimit.tooLong).toBe(false)
    expect(over.tooLong).toBe(true)
  })

  it("measures the encoded text: accents and line breaks take more room", () => {
    // 400 characters of plain text, 2400 once encoded (%C3%A1 is 6 characters).
    expect(whatsappUrl("5511999999999", "á".repeat(400)).tooLong).toBe(true)
    // 700 line breaks: 700 plain characters, 2100 encoded (%0A is 3).
    expect(whatsappUrl("5511999999999", "\n".repeat(700)).tooLong).toBe(true)
    expect(whatsappUrl("5511999999999", "a".repeat(700)).tooLong).toBe(false)
  })

  it("keeps the text in the URL even when it is too long", () => {
    const { url, tooLong } = whatsappUrl("5511999999999", "á".repeat(400))

    expect(tooLong).toBe(true)
    expect(url).toContain(encodeURIComponent("á".repeat(400)))
  })

  it("keeps only the digits of the number", () => {
    expect(whatsappUrl("+55 (11) 99999-9999", "oi").url).toStartWith(
      "https://wa.me/5511999999999?"
    )
  })
})

describe("whatsappChatUrl", () => {
  it("opens the conversation without any text", () => {
    expect(whatsappChatUrl("+55 (11) 99999-9999")).toBe(
      "https://wa.me/5511999999999"
    )
  })
})
