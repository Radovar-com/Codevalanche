/**
 * MOVING AND MARKING A PICK - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure
 * as script text.
 *
 * Annotation wave 1 (Maintainer, 17 Dec 2026): the note is written beside the
 * element. The Studio's own window draws the note and keeps its words
 * (`CodevalancheStudioAnnotationNoteCard`); the page only says which element
 * was picked, and:
 *
 * - moves the pick to its parent or to the child under the press (the arrow
 *   keys, here or asked by the note with `move_pick`);
 * - Alt+drag marks words instead of an element (the quote travels with it);
 * - open shadow roots are looked into, so a web component's own
 *   button is picked, not its host.
 *
 * Uses from the overlay: `OVERLAY_ATTRIBUTE`, `ACCENT_RGB`, `parentOf`,
 * `createVisibilityReader`, `sanitizeText`, `selectElement`, `lastPickElement`,
 * `lastPickId`, `lastPressPoint`. Defines: `navigatePick`,
 * `deepElementFromPoint`, `caretFromPoint`, `rangeBetween`, `paintTextRange`,
 * `hideTextRange`, `readRangeEvidence`.
 */
export function buildCodevalanchePreviewInspectorPickScript() {
  return String.raw`
  let textRangeNodes = [];

  // The next element up or down from the current pick that a person can see;
  // down follows the point the person pressed, so it goes back the way it came.
  function navigatePick(direction) {
    const current = lastPickElement;
    if (!(current instanceof Element) || !current.isConnected) return false;
    const reader = createVisibilityReader();
    let next = null;
    if (direction === "parent") {
      for (let node = parentOf(current); node; node = parentOf(node)) {
        if (node === document.body || node === document.documentElement) break;
        if (reader.isVisible(node)) { next = node; break; }
      }
    } else {
      const point = lastPressPoint;
      const children = Array.from(current.shadowRoot ? current.shadowRoot.children : current.children).filter((child) => !isOverlayNode(child) && reader.isVisible(child));
      if (point) next = children.find((child) => {
        const rect = child.getBoundingClientRect();
        return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
      }) || null;
      if (!next) next = children[0] || null;
    }
    if (!next) return false;
    selectElement(next, null, null, { replacesPickId: lastPickId });
    return true;
  }

  // What shows at a point, looked for inside open shadow roots too.
  function deepElementFromPoint(element, x, y) {
    let current = element;
    for (let depth = 0; current && current.shadowRoot && depth < 8; depth += 1) {
      let inner = null;
      try { inner = current.shadowRoot.elementFromPoint(x, y); } catch { inner = null; }
      if (!inner || inner === current) break;
      current = inner;
    }
    return current;
  }

  function caretFromPoint(x, y) {
    try {
      if (document.caretRangeFromPoint) {
        const range = document.caretRangeFromPoint(x, y);
        return range ? { node: range.startContainer, offset: range.startOffset } : null;
      }
      if (document.caretPositionFromPoint) {
        const position = document.caretPositionFromPoint(x, y);
        return position ? { node: position.offsetNode, offset: position.offset } : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  // The words between two carets, in reading order.
  function rangeBetween(start, end) {
    if (!start || !end) return null;
    try {
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      if (range.collapsed) {
        range.setStart(end.node, end.offset);
        range.setEnd(start.node, start.offset);
      }
      return range.collapsed ? null : range;
    } catch {
      return null;
    }
  }

  function paintTextRange(range) {
    hideTextRange();
    if (!range) return;
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0).slice(0, 60);
    for (const rect of rects) {
      const node = document.createElement("div");
      node.setAttribute(OVERLAY_ATTRIBUTE, "text");
      node.setAttribute("aria-hidden", "true");
      node.setAttribute("style", "position:fixed;pointer-events:none;z-index:2147483646;background:rgba(" + ACCENT_RGB + ",.32);border-radius:2px;left:" + rect.left + "px;top:" + rect.top + "px;width:" + rect.width + "px;height:" + rect.height + "px");
      document.documentElement.appendChild(node);
      textRangeNodes.push(node);
    }
  }

  function hideTextRange() {
    for (const node of textRangeNodes) node.remove();
    textRangeNodes = [];
  }

  // A marked passage: the element that holds all of it, its words, and where they are.
  function readRangeEvidence(range) {
    if (!range) return null;
    const quote = sanitizeText(range.toString(), 300);
    if (!quote) return null;
    let holder = range.commonAncestorContainer;
    if (holder && holder.nodeType !== Node.ELEMENT_NODE) holder = holder.parentElement;
    if (!(holder instanceof Element) || holder === document.body || holder === document.documentElement) return null;
    const bounds = range.getBoundingClientRect();
    return { element: holder, quote, box: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } };
  }
`
}
