// Positions computed from the clip reach the style sheet as custom properties.
export function measure(values: Record<`--${string}`, string>) {
  return (node: HTMLElement | null) => {
    if (node) for (const [name, value] of Object.entries(values)) node.style.setProperty(name, value)
  }
}
