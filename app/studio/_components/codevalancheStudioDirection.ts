export type CodevalancheTextDirection = "ltr" | "rtl"

export function resolveCodevalancheLogicalStartWidth(input: {
  clientX: number
  viewportWidth: number
  direction: CodevalancheTextDirection
}): number {
  return input.direction === "rtl"
    ? input.viewportWidth - input.clientX
    : input.clientX
}

export function resolveCodevalancheLogicalResizeDelta(input: {
  startX: number
  currentX: number
  direction: CodevalancheTextDirection
}): number {
  const physicalDelta = input.currentX - input.startX
  return input.direction === "rtl" ? -physicalDelta : physicalDelta
}

export function readCodevalancheTextDirection(element?: Element | null): CodevalancheTextDirection {
  if (typeof window === "undefined") return "ltr"
  const target = element || document.documentElement
  return window.getComputedStyle(target).direction === "rtl" ? "rtl" : "ltr"
}
