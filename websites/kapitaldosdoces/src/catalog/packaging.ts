type PackagingInput = {
  embalagem?: string | null
  unidades?: number | null
  peso_total_g?: number | null
  peso_unidade_g?: number | null
}

const positive = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0

const decimal = (n: number, digits: number): string =>
  String(Number(n.toFixed(digits))).replace(".", ",")

const weight = (grams: number): string =>
  grams >= 1000 ? `${decimal(grams / 1000, 3)} kg` : `${decimal(grams, 1)} g`

// "Pote - 30 un. - 50 g cada - 1,5 kg": how many come in the packaging and
// how much each one weighs. Parts without data are left out.
const packagingText = (input: PackagingInput): string => {
  const { embalagem, unidades, peso_total_g, peso_unidade_g } = input
  const parts: string[] = []
  if (embalagem) parts.push(embalagem[0]!.toUpperCase() + embalagem.slice(1))

  if (unidades === 1) {
    const single = positive(peso_unidade_g) ? peso_unidade_g : peso_total_g
    if (positive(single)) parts.push(weight(single))
    return parts.join(" - ")
  }

  if (positive(unidades)) parts.push(`${unidades} un.`)
  let each: number | null = null
  if (positive(peso_unidade_g)) each = peso_unidade_g
  else if (positive(peso_total_g) && positive(unidades))
    each = peso_total_g / unidades
  if (each !== null) parts.push(`${weight(each)} cada`)
  if (positive(peso_total_g)) parts.push(weight(peso_total_g))
  return parts.join(" - ")
}

export { packagingText }
export type { PackagingInput }
