import { cartTotal } from "./cart"
import type { CartLine, Catalog } from "./cart"
import { formatBRL } from "./money"

// Longest encoded message put in the URL. Conservative: long links break in
// some browsers and apps. Over it, the caller copies the text instead.
const MAX_ENCODED_MESSAGE = 1800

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
  return [
    "Olá! Quero fazer um pedido:",
    ...rows,
    ...(hasPriced ? [`Total estimado: ${formatBRL(totalCents)}`] : []),
  ].join("\n")
}

const whatsappUrl = (
  number: string,
  message: string
): { url: string; tooLong: boolean } => {
  const base = `https://wa.me/${number.replace(/\D/g, "")}`
  const text = encodeURIComponent(message)
  return text.length > MAX_ENCODED_MESSAGE
    ? { url: base, tooLong: true }
    : { url: `${base}?text=${text}`, tooLong: false }
}

export { MAX_ENCODED_MESSAGE, buildOrderMessage, whatsappUrl }
