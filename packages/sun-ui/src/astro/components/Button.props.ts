import type { HTMLAttributes } from "astro/types"

type ButtonOwnProps = {
  block?: boolean
  centered?: boolean
  className?: string
}

// One member per rendered tag, told apart by `as`. A link has to say so,
// otherwise it renders a button and drops its `href`; a button takes none.
type LinkButtonProps = ButtonOwnProps & HTMLAttributes<"a"> & { as: "a" }

type NativeButtonProps = ButtonOwnProps &
  HTMLAttributes<"button"> & { as?: "button"; href?: never }

type ButtonProps = LinkButtonProps | NativeButtonProps

export type { ButtonProps }
