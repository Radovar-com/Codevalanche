/**
 * THE QUICK VISUAL TWEAKS - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure.
 *
 * Annotation wave 2 (Maintainer, 17 Dec 2026): under the note, one row of small
 * buttons changes the picked element on the page itself - text color,
 * background, text size, spacing, corners, and its words - so the person sees
 * the result before asking. The buttons and what they changed belong to the
 * note, which the Studio's window draws (`useStudioAnnotationNote`); the page
 * only shows the value it is given (`tweak`). The page's own code is untouched:
 * the change is an inline style on the element until the page reloads, and a
 * note that is dropped puts everything back (`tweaks_end`).
 *
 * Uses from the overlay: `picks`. Defines: `applyTweak`, `endTweaks`.
 */
export function buildCodevalanchePreviewInspectorTweaksScript() {
  return String.raw`
  const TWEAK_PROPERTIES = ["color", "background-color", "font-size", "padding", "border-radius", "text"];
  // What each changed element showed before, by property.
  let tweakState = new Map();

  // A shorthand write can erase a mix of inline longhands and priorities.
  function originalStyles(element, property) {
    const names = property === "padding" ? ["padding-top", "padding-right", "padding-bottom", "padding-left"]
      : property === "border-radius" ? ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"]
      : [property];
    return names.map((name) => ({ name, value: element.style.getPropertyValue(name), priority: element.style.getPropertyPriority(name) }));
  }

  function rememberOriginal(element, property) {
    const entry = tweakState.get(property) || { originals: [] };
    tweakState.set(property, entry);
    if (entry.originals.some((original) => original.element === element)) return;
    entry.originals.push({
      element,
      from: property === "text" ? element.textContent : null,
      styles: property === "text" ? [] : originalStyles(element, property),
    });
  }

  function applyTweak(pickIds, property, value) {
    if (!Array.isArray(pickIds) || TWEAK_PROPERTIES.indexOf(property) === -1 || typeof value !== "string") return;
    for (const pickId of pickIds) {
      const element = picks.get(pickId) && picks.get(pickId).element;
      if (!(element instanceof Element) || !element.isConnected) continue;
      // Words are changed only where there are words and nothing else.
      if (property === "text" && element.childElementCount > 0) continue;
      rememberOriginal(element, property);
      if (property === "text") element.textContent = value;
      else element.style.setProperty(property, value, "important");
    }
  }

  // Kept: the page keeps showing the change, and the next note starts clean.
  function endTweaks(keep) {
    if (keep) tweakState = new Map();
    else revertTweaks();
  }

  // Dropped: every element shows what it showed before.
  function revertTweaks() {
    for (const [property, entry] of tweakState) {
      for (const original of entry.originals) {
        if (!original.element.isConnected) continue;
        if (property === "text") original.element.textContent = original.from;
        else for (const style of original.styles) {
          if (style.value) original.element.style.setProperty(style.name, style.value, style.priority);
          else original.element.style.removeProperty(style.name);
        }
        if (original.element.getAttribute("style") === "") original.element.removeAttribute("style");
      }
    }
    tweakState = new Map();
  }
`
}
