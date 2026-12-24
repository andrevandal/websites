import type { HTMLAttributes } from "astro/types"

type CollapseProps = {
  /** Initial state. Toggle at runtime with the `data-open` attribute or `useDisclosure`. */
  open?: boolean
} & HTMLAttributes<"div">

export type { CollapseProps }
