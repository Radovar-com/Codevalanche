/**
 * WHAT A PERSON SEES - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure
 * as script text: what a press, a hover or a drawn box is about, and the words
 * of an element a person can read. Never a layer nobody can see.
 *
 * Uses from the overlay: `isOverlayNode`, `clampNumber`.
 * Defines: `parentOf`, `createVisibilityReader`, `resolvePointTarget`,
 * `resolveBoxTarget`, `readVisibleText` (and their helpers).
 */
export function buildCodevalanchePreviewInspectorVisibilityScript() {
  return `
  // A drawn box is read at a grid of points, at most this many per side.
  const BOX_SAMPLES_MAX = 9;
  // A box names the smallest visible element under at least this share of it.
  const BOX_COVERAGE = 0.6;
  // Below this an element, with what it sits in, shows nothing a person sees.
  const MIN_VISIBLE_OPACITY = 0.03;

  // The element an element is laid out in, across a shadow root's edge.
  function parentOf(node) {
    if (node.parentElement) return node.parentElement;
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    return root && root !== document && root.host instanceof Element ? root.host : null;
  }

  function isTransparentColor(value) {
    const text = String(value || "").trim().toLowerCase();
    if (!text || text === "transparent") return true;
    const legacy = /^(?:rgba?|hsla?)\\(([^)]*)\\)$/.exec(text);
    if (legacy) {
      const parts = legacy[1].split(/[\\s,/]+/).filter(Boolean);
      return parts.length >= 4 && parseFloat(parts[3]) <= 0;
    }
    const alpha = /\\/\\s*([0-9.]+)%?\\s*\\)$/.exec(text);
    return Boolean(alpha) && parseFloat(alpha[1]) <= 0;
  }

  function readFilterOpacity(filter) {
    if (!filter || filter === "none") return 1;
    let factor = 1;
    const pattern = /opacity\\(\\s*([0-9.]+)(%?)\\s*\\)/g;
    let match = pattern.exec(filter);
    while (match) {
      const value = parseFloat(match[1]);
      factor *= match[2] ? value / 100 : value;
      match = pattern.exec(filter);
    }
    return Number.isFinite(factor) ? Math.max(0, factor) : 1;
  }

  // WHAT A PERSON SEES. The browser's hit test answers what takes the
  // pointer, and a page can put there what nobody sees: a bottom sheet waiting
  // at opacity 0, rows of a transparent sheet that still take the pointer, a
  // layer marked as nothing that paints nothing. Owner, 14 Oct 2026 (EXE
  // 0.2.9416): a box over a phone mockup's lower card ("Free To Spend",
  // "SHOW CARD DETAILS") went to the agent as the "Choose card details" sheet
  // hidden over it. One reader per pick, so each style is read once.
  function createVisibilityReader() {
    const styles = new Map();
    const opacities = new Map();
    function styleOf(element) {
      let style = styles.get(element);
      if (!style) {
        style = window.getComputedStyle(element);
        styles.set(element, style);
      }
      return style;
    }
    // Opacity multiplies down the tree: a child at 1 inside a sheet at 0 shows nothing.
    function opacityOf(element) {
      if (opacities.has(element)) return opacities.get(element);
      const style = styleOf(element);
      const own = parseFloat(style.opacity);
      const parent = parentOf(element);
      const value = (Number.isFinite(own) ? Math.max(0, own) : 1) * readFilterOpacity(style.filter) *
        (parent ? opacityOf(parent) : 1);
      opacities.set(element, value);
      return value;
    }
    // A layer marked as nothing (aria-hidden, inert) that paints nothing of
    // its own: no fill, picture, border, shadow or text.
    function paintsItself(element, style) {
      if (/^(?:img|picture|video|canvas|svg|iframe|embed|object|input|textarea|select)$/i.test(element.localName)) return true;
      if (!isTransparentColor(style.backgroundColor)) return true;
      if (style.backgroundImage && style.backgroundImage !== "none") return true;
      if (style.boxShadow && style.boxShadow !== "none") return true;
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        if (parseFloat(style["border" + side + "Width"]) > 0 && style["border" + side + "Style"] !== "none" &&
          !isTransparentColor(style["border" + side + "Color"])) return true;
      }
      if (isTransparentColor(style.color)) return false;
      return Array.from(element.childNodes).some((child) =>
        child.nodeType === Node.TEXT_NODE && String(child.nodeValue || "").trim().length > 0);
    }
    // Rendered, visible and not see-through, whatever its size.
    function isShown(element) {
      const style = styleOf(element);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (/^rect\\(0(?:px)?,? 0(?:px)?,? 0(?:px)?,? 0(?:px)?\\)$/.test(style.clip)) return false;
      return opacityOf(element) >= MIN_VISIBLE_OPACITY;
    }
    return {
      styleOf,
      opacityOf,
      // An element a person can see: shown, with an area, and not a layer
      // marked as nothing that paints nothing.
      isVisible(element) {
        if (!(element instanceof Element) || isOverlayNode(element) || !isShown(element)) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return false;
        return !element.closest('[aria-hidden="true"],[inert]') || paintsItself(element, styleOf(element));
      },
    };
  }

  // The topmost element a person can see in a hit-test stack; null when only
  // the page itself, or nothing anyone can see, is there.
  function findVisibleInStack(stack, reader) {
    for (const element of stack) {
      if (element === document.documentElement || element === document.body) continue;
      if (reader.isVisible(element)) return element;
    }
    return null;
  }

  function readHitStack(x, y) {
    try {
      return document.elementsFromPoint(x, y);
    } catch {
      return null;
    }
  }

  // What a press or a hover at a point is about: the browser's answer when a
  // person can see it, else the first thing under it they can. A point the
  // page cannot be hit-tested at keeps the browser's answer.
  function resolvePointTarget(target, x, y) {
    const stack = readHitStack(x, y);
    if (!stack || stack.indexOf(target) === -1) return target;
    return findVisibleInStack(stack, createVisibilityReader());
  }

  // THE BOX. What a drawn box is about: the smallest element a person can see
  // under most of the box, read at a grid of points. What counts at a point is
  // what shows there, never a layer nobody can see.
  function resolveBoxTarget(box) {
    const reader = createVisibilityReader();
    const columns = Math.round(clampNumber(box.width / 24 + 1, 3, BOX_SAMPLES_MAX));
    const rows = Math.round(clampNumber(box.height / 24 + 1, 3, BOX_SAMPLES_MAX));
    const total = columns * rows;
    const counts = new Map();
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const stack = readHitStack(
          box.left + (box.width * (column + 0.5)) / columns,
          box.top + (box.height * (row + 0.5)) / rows,
        );
        const hit = stack ? findVisibleInStack(stack, reader) : null;
        for (let node = hit; node && node !== document.body && node !== document.documentElement; node = parentOf(node)) {
          counts.set(node, (counts.get(node) || 0) + 1);
        }
      }
    }
    let best = null;
    let bestArea = Infinity;
    let fallback = null;
    let fallbackCount = 0;
    let fallbackArea = Infinity;
    for (const [element, count] of counts) {
      if (!reader.isVisible(element)) continue;
      const rect = element.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (count / total >= BOX_COVERAGE && area < bestArea) {
        best = element;
        bestArea = area;
      }
      // Most of the box shows the page itself: what shows in most of the rest.
      if (count > fallbackCount || (count === fallbackCount && area < fallbackArea)) {
        fallback = element;
        fallbackCount = count;
        fallbackArea = area;
      }
    }
    return best || fallback;
  }

  // The words of an element a person can read: its innerText, unless some of
  // that text is there but cannot be seen (a see-through layer, a sheet
  // clipped away below the screen); then only the rest.
  function readVisibleText(element) {
    const full = element.innerText || element.textContent;
    let walker = null;
    try {
      walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    } catch {
      return full;
    }
    const reader = createVisibilityReader();
    const parts = [];
    let unseen = false;
    let read = 0;
    for (let node = walker.nextNode(); node && read < 400; node = walker.nextNode()) {
      const value = String(node.nodeValue || "");
      if (!value.trim()) continue;
      read += 1;
      const seen = readTextVisibility(node, reader);
      if (seen === "seen") parts.push(value);
      else if (seen === "unseen") unseen = true;
    }
    return unseen ? parts.join(" ") : full;
  }

  // "skipped": not rendered, which innerText leaves out too; "unseen": laid
  // out but transparent, or clipped away by a box that does not scroll.
  function readTextVisibility(node, reader) {
    const parent = node.parentElement;
    if (!parent || parent.getClientRects().length === 0) return "skipped";
    const style = reader.styleOf(parent);
    if (style.visibility !== "visible") return "skipped";
    if (reader.opacityOf(parent) < MIN_VISIBLE_OPACITY) return "unseen";
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    for (let box = parent; box; box = parentOf(box)) {
      const boxStyle = reader.styleOf(box);
      const clipsX = boxStyle.overflowX === "hidden" || boxStyle.overflowX === "clip";
      const clipsY = boxStyle.overflowY === "hidden" || boxStyle.overflowY === "clip";
      if (!clipsX && !clipsY) continue;
      const bounds = box.getBoundingClientRect();
      if (clipsX && (rect.right <= bounds.left || rect.left >= bounds.right)) return "unseen";
      if (clipsY && (rect.bottom <= bounds.top || rect.top >= bounds.bottom)) return "unseen";
    }
    return "seen";
  }
`
}
