// Price in reais -> integer cents. Rounds through two decimals first so
// binary noise (0.1 + 0.2) cannot move a cent. Zero, negative and non-finite
// prices read as "no price".
const toCents = (price: number | null | undefined): number | null => {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0)
    return null
  return Math.round(Number(price.toFixed(2)) * 100)
}

const brl = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
})

// Plain space instead of the non-breaking one Intl emits, so the text pastes
// cleanly into WhatsApp.
const formatBRL = (cents: number): string =>
  brl.format(cents / 100).replace(/\u00a0/g, " ")

export { formatBRL, toCents }
