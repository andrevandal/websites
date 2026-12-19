import type { AstroComponentFactory } from "astro/runtime/server/index"
import type { CollapseProps } from "./Collapse.props.ts"

declare const SunCollapse: (props: CollapseProps) => AstroComponentFactory
export default SunCollapse
export type { CollapseProps }
