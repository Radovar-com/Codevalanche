/**
 * Puts an element where a measurement said, in the same commit that drew it
 * (Floating UI's `Object.assign(element.style, …)`). For places computed while
 * the app runs; a fixed size belongs in a class.
 */
export function placeElement(element: HTMLElement | null, place: Partial<Record<"left" | "top" | "width" | "height", string>>): void {
  if (element) Object.assign(element.style, place)
}
