import { getSecret, S3_PUBLIC_URL } from "astro:env/server"
import { assetUrl } from "@vandal-websites/sun-ui/astro/runtime-env"

const fileUrl = (path: string): string =>
  assetUrl(getSecret, path, S3_PUBLIC_URL)

export { fileUrl }
