type PackagingInput = {
  embalagem?: string | null
  unidades?: number | null
  peso_total_g?: number | null
  peso_unidade_g?: number | null
}

// Shown where the catalogue list has no data, so the gap is easy to spot and
// fill in the admin.
const UNKNOWN = "{??}"

const positive = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0

const decimal = (n: number, digits: number): string =>
  String(Number(n.toFixed(digits))).replace(".", ",")

// "1,2kg", "40g": no space between the number and the unit.
const weight = (grams: number | null): string => {
  if (grams === null) return UNKNOWN
  return grams >= 1000
    ? `${decimal(grams / 1000, 3)}kg`
    : `${decimal(grams, 1)}g`
}

const count = (units: number | null | undefined): string =>
  positive(units) ? String(units) : UNKNOWN

// The explicit unit weight wins over the one computed from the total.
const eachWeight = ({
  unidades,
  peso_total_g,
  peso_unidade_g,
}: PackagingInput): number | null => {
  if (positive(peso_unidade_g)) return peso_unidade_g
  if (positive(peso_total_g) && positive(unidades))
    return peso_total_g / unidades
  return null
}

// Weight of the closed packaging; a list that only gives the unit weight
// still determines it.
const totalWeight = (input: PackagingInput): number | null => {
  const { unidades, peso_total_g, peso_unidade_g } = input
  if (positive(peso_total_g)) return peso_total_g
  if (positive(unidades) && positive(peso_unidade_g))
    return unidades * peso_unidade_g
  return null
}

// A product sold by the unit has no count: its weight is the unit weight, else
// the total.
const singleWeight = ({
  peso_unidade_g,
  peso_total_g,
}: PackagingInput): number | null =>
  positive(peso_unidade_g)
    ? peso_unidade_g
    : positive(peso_total_g)
      ? peso_total_g
      : null

const capitalize = (text: string): string =>
  text[0]!.toUpperCase() + text.slice(1)

// "Paçocão Caseiro 1,2kg (30un/40g)", or "Barra Paçoca 130g (unidade)" for a
// product sold by the unit. `title` is the sweet alone; whatever the list does
// not give shows as "{??}". `presentation` ("display", "pote") goes right after
// the title: "Paçoquinha Display 900g (50un/18g)".
const productName = (
  title: string,
  input: PackagingInput,
  presentation?: string | null
): string => {
  const head = presentation ? `${title} ${capitalize(presentation)}` : title
  if (input.unidades === 1)
    return `${head} ${weight(singleWeight(input))} (unidade)`
  return `${head} ${weight(totalWeight(input))} (${count(input.unidades)}un/${weight(eachWeight(input))})`
}

// Names for the products of one brand. The presentation joins the name only
// when two products would otherwise read the same (same sweet, units and
// weights) and differ in presentation.
const productNames = (
  items: readonly (PackagingInput & { title: string })[]
): string[] => {
  const plain = items.map(item => productName(item.title, item))
  const groups = new Map<string, Set<string | null | undefined>>()
  for (const [index, name] of plain.entries()) {
    const kinds = groups.get(name) ?? new Set()
    kinds.add(items[index]!.embalagem)
    groups.set(name, kinds)
  }
  return items.map((item, index) =>
    groups.get(plain[index]!)!.size > 1
      ? productName(item.title, item, item.embalagem)
      : plain[index]!
  )
}

// "Pote de 1,2kg contendo 30 unidades de 40g"; "Barra de 130g" for one unit.
const packagingText = (input: PackagingInput): string => {
  const { embalagem, unidades } = input
  const kind = embalagem ? capitalize(embalagem) : "Embalagem"
  if (unidades === 1) return `${kind} de ${weight(singleWeight(input))}`
  return `${kind} de ${weight(totalWeight(input))} contendo ${count(unidades)} unidades de ${weight(eachWeight(input))}`
}

export { packagingText, productName, productNames }
export type { PackagingInput }
