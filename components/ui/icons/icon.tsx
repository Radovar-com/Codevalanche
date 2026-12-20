import { forwardRef, type ComponentPropsWithoutRef, type ForwardRefExoticComponent, type ReactNode, type RefAttributes } from "react"

export type IconCategory =
  | "navigation" | "composer" | "files-git" | "approvals-status"
  | "actions" | "media-voice" | "ai-agent" | "system"

export type IconSize = "sm" | "md" | "lg"
type IconGradient = { vector: { x1: number; x2: number; y1: number; y2: number }; stops: readonly { offset: number; color: string }[] }
export type IconProps = Omit<ComponentPropsWithoutRef<"svg">, "children"> & {
  /** Numeric sizes remain supported for existing illustrations and compact slots. */
  size?: number | string
  absoluteStrokeWidth?: boolean
  gradient?: IconGradient | null
  variant?: "regular" | "active"
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>
export type IconEntry<Name extends string = string> = Readonly<{
  name: Name
  category: IconCategory
  component: IconComponent
  notes: string
}>

export const ICON_STROKE = 1.6
const DEFAULT_SIZE: Record<IconSize, number> = { sm: 14, md: 16, lg: 20 }

type Drawing = (props: IconProps & RefAttributes<SVGSVGElement>) => ReactNode

export function defineIcon(name: string, category: IconCategory, notes: string, draw: Drawing) {
  const component = forwardRef<SVGSVGElement, IconProps>(function AppGlyph({
    size = "md",
    variant = "regular",
    className,
    "aria-label": label,
    "aria-labelledby": labelledBy,
    "aria-hidden": hidden,
    // Legacy values are accepted during migration. The library owns the stroke.
    strokeWidth: _strokeWidth,
    absoluteStrokeWidth: _absoluteStrokeWidth,
    fillOpacity,
    ...props
  }, ref) {
    const slot = Object.hasOwn(DEFAULT_SIZE, size) ? size as IconSize : undefined
    const dimension = slot ? DEFAULT_SIZE[slot] : size
    return draw({
      ref,
      width: dimension,
      height: dimension,
      ...props,
      className: className ? "shrink-0 " + className : "shrink-0",
      strokeWidth: ICON_STROKE,
      ...(variant === "active" && !props.fill ? { fill: "currentColor" } : {}),
      fillOpacity: fillOpacity ?? (variant === "active" ? 0.14 : undefined),
      focusable: "false",
      role: props.role ?? (label || labelledBy ? "img" : undefined),
      "aria-label": label,
      "aria-labelledby": labelledBy,
      "aria-hidden": hidden ?? (label || labelledBy ? undefined : true),
      ...{ "data-app-icon": name, "data-icon-size": slot },
    })
  })
  component.displayName = name
  return Object.assign(component, { entry: { name, category, notes, component } as const })
}

export function outline(drawing: ReactNode) {
  return ({ ref, ...props }: IconProps & RefAttributes<SVGSVGElement>) => (
    <svg ref={ref} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...props}>
      {drawing}
    </svg>
  )
}
