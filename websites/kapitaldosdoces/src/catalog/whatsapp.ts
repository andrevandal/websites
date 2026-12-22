import { cartTotal } from "./cart"
import type { CartLine, Catalog } from "./cart"
import { formatBRL } from "./money"

// Longest wa.me URL, encoded, that the cart opens. Conservative: long links
// break in some browsers and apps. Over it, the order is copied instead.
const MAX_WHATSAPP_URL_LENGTH = 2000

const buildOrderMessage = (
  lines: readonly CartLine[],
  products: Catalog
): string => {
  const present = lines.filter(line => products.has(line.id))
  const rows = present.map(line => {
    const product = products.get(line.id)!
    const price =
      product.priceCents === null
        ? "preço a consultar"
        : formatBRL(product.priceCents)
    return `${line.qty}x ${product.name} (${product.brand}) - ${price}`
  })
  const { totalCents, unpriced } = cartTotal(present, products)
  const hasPriced = unpriced < present.length
  // Blank lines set the greeting, the items and the total apart.
  return [
    "*Olá! Quero fazer um pedido:*",
    ...(rows.length > 0 ? ["", ...rows] : []),
    ...(hasPriced ? ["", `*Total estimado:* ${formatBRL(totalCents)}`] : []),
  ].join("\n")
}

const whatsappChatUrl = (number: string): string =>
  `https://wa.me/${number.replace(/\D/g, "")}`

// `tooLong` compares the final, encoded URL with the limit: accents and line
// breaks take 3 to 6 characters once encoded.
const whatsappUrl = (
  number: string,
  message: string
): { url: string; tooLong: boolean } => {
  const url = `${whatsappChatUrl(number)}?text=${encodeURIComponent(message)}`
  return { url, tooLong: url.length > MAX_WHATSAPP_URL_LENGTH }
}

export {
  MAX_WHATSAPP_URL_LENGTH,
  buildOrderMessage,
  whatsappChatUrl,
  whatsappUrl,
}
