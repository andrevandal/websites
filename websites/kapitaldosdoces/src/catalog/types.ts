type CatalogBrand = { id: string; name: string; order: number }

type CatalogProduct = {
  id: string
  name: string
  brandId: string
  brand: string
  // Integer cents of the price per packaging; null means "consultar".
  priceCents: number | null
  packaging: string
  image: string | null
}

export type { CatalogBrand, CatalogProduct }
