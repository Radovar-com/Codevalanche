import { PAINTED_COLORS } from "../../ui/painted-colors.ts"

/**
 * THE NOTE ON THE PAGE - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure
 * as script text.
 *
 * Annotation wave 1 (Maintainer, 17 Dec 2026): "click an element and a small field
 * opens right next to it". Before this a pick only became a chip in the chat
 * composer and the person wrote far from what they marked; with several
 * elements nothing said which words went with which. Now:
 *
 * - a pick opens a small card beside the element: write (Enter keeps it,
 *   Shift+Enter breaks the line, Escape closes it without a note), the note
 *   travels with that element's chip;
 * - the arrow keys move the pick to the parent (Up) or the child under the
 *   press (Down) - from the card while it is empty, or anywhere while a pick is
 *   on screen - and the note goes with it;
 * - Shift+click adds another element to the same note;
 * - Alt+drag marks words instead of an element (the quote travels with it);
 * - open shadow roots are looked into, so a web component's own
 *   button is picked, not its host.
 *
 * The card is drawn only where the host allows notes (`set_enabled.notes`):
 * the project's own pages. On someone else's site a note typed into the page
 * could be read by the site's own scripts (session recorders read every
 * field), so there the note is written in the composer as before.
 *
 * Uses from the overlay: `post`, `OVERLAY_ATTRIBUTE`, `ACCENT`, `ACCENT_INK`,
 * `ACCENT_RGB`, `RING_RGB`, `clampNumber`, `parentOf`, `createVisibilityReader`,
 * `sanitizeText`, `pins`, `picks`, `paintOverlay`, `hideOverlay`.
 * Defines: `noteLabels`, `noteCard`, `openNoteCard`, `closeNoteCard`,
 * `layoutNoteCard`, `handleNoteKey`, `navigatePick`, `deepElementFromPoint`,
 * `caretFromPoint`, `paintTextRange`, `hideTextRange`, `readRangeEvidence`.
 */
export function buildCodevalanchePreviewInspectorNoteScript() {
  // The colour is joined outside the template so the script stays one literal.
  return "\n  const NOTE_INK = " + JSON.stringify(PAINTED_COLORS.inspectorNoteInk) + ";" + String.raw`
  const NOTE_MAX_CHARS = 2000;
  const NOTE_WIDTH_PX = 288;
  // The host's words for the card, in the person's language; null: no card on this page.
  let noteLabels = null;
  // The open card: its host node, the textarea, and the picks the note is about.
  let noteCard = null;
  let textRangeNodes = [];

  function buildNoteCard() {
    const host = document.createElement("div");
    host.setAttribute(OVERLAY_ATTRIBUTE, "note");
    host.style.position = "fixed";
    host.style.zIndex = "2147483647";
    host.style.width = NOTE_WIDTH_PX + "px";
    host.style.left = "0px";
    host.style.top = "0px";
    let root = host;
    try { root = host.attachShadow({ mode: "closed" }); } catch { root = host; }
    const card = document.createElement("div");
    card.setAttribute("style", [
      "box-sizing:border-box", "width:100%", "padding:8px 10px 6px", "border-radius:10px",
      "background:rgb(" + RING_RGB + ")", "color:" + NOTE_INK, "box-shadow:0 8px 24px rgba(0,0,0,.28), 0 0 0 1px rgba(" + ACCENT_RGB + ",.45)",
      "font:13px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif", "text-align:left", "direction:auto",
    ].join(";"));
    const row = document.createElement("div");
    row.setAttribute("style", "display:flex;align-items:flex-start;gap:8px");
    const badge = document.createElement("span");
    badge.setAttribute("style", [
      "flex:none", "min-width:18px", "height:18px", "margin-top:2px", "padding:0 5px", "box-sizing:border-box", "border-radius:9px",
      "background:" + ACCENT, "color:" + ACCENT_INK, "font:600 11px/18px system-ui,sans-serif", "text-align:center",
    ].join(";"));
    const field = document.createElement("textarea");
    field.setAttribute("rows", "1");
    field.setAttribute("maxlength", String(NOTE_MAX_CHARS));
    field.setAttribute("spellcheck", "true");
    field.setAttribute("dir", "auto");
    field.setAttribute("style", [
      "flex:1", "min-width:0", "min-height:20px", "max-height:120px", "margin:0", "padding:1px 0", "border:0", "outline:0", "resize:none",
      "background:transparent", "color:inherit", "font:inherit", "overflow:auto",
    ].join(";"));
    const hint = document.createElement("div");
    hint.setAttribute("style", "margin-top:4px;color:rgba(242,247,247,.62);font-size:11px;line-height:1.3");
    row.appendChild(badge);
    row.appendChild(field);
    card.appendChild(row);
    card.appendChild(hint);
    // Annotation wave 2: the quick visual tweaks, under the note.
    const tweaks = buildTweakRow(card);
    root.appendChild(card);
    // Keys typed in the note are the note's: the page under it never hears them.
    for (const type of ["keydown", "keyup", "keypress", "input", "beforeinput", "paste", "copy", "cut", "compositionstart", "compositionend"]) {
      field.addEventListener(type, (event) => {
        if (type === "keydown") handleNoteKey(event);
        event.stopPropagation();
      });
    }
    field.addEventListener("input", () => {
      field.style.height = "auto";
      field.style.height = Math.min(120, field.scrollHeight) + "px";
    });
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    document.documentElement.appendChild(host);
    return { host, field, badge, hint, tweaks, picks: [] };
  }

  // The number the chip will carry: the host numbers chips in the order they were added.
  function guessNoteNumber(pickId) {
    const known = pins.find((pin) => pin && pin.pickId === pickId);
    return known ? known.number : pins.length + 1;
  }

  function openNoteCard(pickId, element, keepText) {
    if (!noteLabels || !(element instanceof Element)) return;
    if (!noteCard) noteCard = buildNoteCard();
    // A new pick while a note is open keeps what was written for the last one.
    if (!keepText) closeNoteCard(true);
    // The arrows moved the pick: a tweak was made on the element it left.
    else revertTweaks();
    const text = keepText ? noteCard.field.value : "";
    noteCard.picks = [{ pickId, element }];
    refreshTweakRow();
    noteCard.field.value = text;
    noteCard.field.setAttribute("placeholder", noteLabels.placeholder || "");
    noteCard.field.setAttribute("aria-label", noteLabels.placeholder || "");
    noteCard.hint.textContent = noteLabels.hint || "";
    noteCard.badge.textContent = String(guessNoteNumber(pickId));
    noteCard.host.style.display = "block";
    layoutNoteCard();
    try { noteCard.field.focus({ preventScroll: true }); } catch { noteCard.field.focus(); }
  }

  // Shift+click: one more element under the same note.
  function extendNoteCard(pickId, element) {
    if (!noteCard || noteCard.host.style.display === "none") return false;
    noteCard.picks.push({ pickId, element });
    noteCard.badge.textContent = noteCard.picks.map((pick) => guessNoteNumber(pick.pickId)).join("+");
    refreshTweakRow();
    layoutNoteCard();
    try { noteCard.field.focus({ preventScroll: true }); } catch { noteCard.field.focus(); }
    return true;
  }

  function isNoteCardOpen() {
    return Boolean(noteCard && noteCard.host.style.display !== "none" && noteCard.picks.length);
  }

  // Keep: the words go to the host for every pick of the card; close: the card goes, its words kept or not.
  function closeNoteCard(keep) {
    if (!isNoteCardOpen()) return;
    const text = noteCard.field.value.replace(/\s+$/, "").slice(0, NOTE_MAX_CHARS);
    if (keep) {
      const wordsOnly = [];
      for (const pick of noteCard.picks) {
        const tweaks = readTweaks(pick.element);
        if (tweaks.length) post({ type: "note_saved", pickIds: [pick.pickId], text, tweaks });
        else if (text.trim()) wordsOnly.push(pick.pickId);
      }
      if (wordsOnly.length) post({ type: "note_saved", pickIds: wordsOnly, text });
    }
    // Kept, the page keeps showing the tweaks; dropped, they are undone.
    if (keep) forgetTweaks(); else revertTweaks();
    noteCard.picks = [];
    noteCard.field.value = "";
    noteCard.field.style.height = "auto";
    noteCard.host.style.display = "none";
    try { noteCard.field.blur(); } catch { /* nothing focused */ }
  }

  // Below the element when it fits, else above, else inside the top of the window; always inside it.
  function layoutNoteCard() {
    if (!isNoteCardOpen()) return;
    const anchor = noteCard.picks[noteCard.picks.length - 1].element;
    if (!anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(NOTE_WIDTH_PX, Math.max(160, window.innerWidth - 16));
    noteCard.host.style.width = width + "px";
    const height = noteCard.host.getBoundingClientRect().height || 64;
    const left = clampNumber(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - 8) top = rect.top - height - 8;
    if (top < 8) top = clampNumber(rect.top + 8, 8, Math.max(8, window.innerHeight - height - 8));
    noteCard.host.style.left = Math.round(left) + "px";
    noteCard.host.style.top = Math.round(top) + "px";
  }

  function handleNoteKey(event) {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      closeNoteCard(true);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeNoteCard(false);
      return;
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !noteCard.field.value && noteCard.picks.length === 1) {
      event.preventDefault();
      navigatePick(event.key === "ArrowUp" ? "parent" : "child");
    }
  }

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
    const previous = noteCard && noteCard.picks.length === 1 ? noteCard.picks[0].pickId : lastPickId;
    selectElement(next, null, null, { replacesPickId: previous, keepNote: true });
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
