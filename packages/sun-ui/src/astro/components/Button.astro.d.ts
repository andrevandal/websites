import type { AstroComponentFactory } from "astro/runtime/server/index"
import type { ButtonProps } from "./Button.props.ts"

declare const SunButton: (props: ButtonProps) => AstroComponentFactory
export default SunButton
export type { ButtonProps }
