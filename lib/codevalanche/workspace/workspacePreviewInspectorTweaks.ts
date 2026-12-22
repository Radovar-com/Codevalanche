import { PAINTED_COLORS } from "../../ui/painted-colors.ts"

/**
 * THE QUICK VISUAL TWEAKS - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure
 * after the note (`workspacePreviewInspectorNote.ts`).
 *
 * Annotation wave 2 (Maintainer, 17 Dec 2026): under the note, one row of small
 * buttons changes the picked element on the page itself - text color,
 * background, text size, spacing, corners, and its words in place - so the
 * person sees the result before asking. The page's own code is untouched: the
 * change is an inline style on the element until the page reloads, and Escape
 * puts everything back. What changed travels with the note as "from X to Y",
 * which the agent turns into a change in the source.
 *
 * Uses from the overlay and the note: `noteCard`, `noteLabels`, `sanitizeText`,
 * `layoutNoteCard`. Defines: `buildTweakRow`, `refreshTweakRow`, `readTweaks`,
 * `forgetTweaks`, `revertTweaks`, `tweakEditing`, `isTweakEditingTarget`,
 * `finishTweakText`.
 */
export function buildCodevalanchePreviewInspectorTweaksScript() {
  // The colour is joined outside the template so the script stays one literal.
  return "\n  const UNKNOWN_COLOR = " + JSON.stringify(PAINTED_COLORS.inspectorUnknownColor) + ";" + String.raw`
  // The element whose words are being edited in place, or null.
  let tweakEditing = null;
  // Track each target separately, including targets added by Shift after the first edit.
  let tweakState = new Map();

  const TWEAKS = [
    { id: "color", glyph: "A", kind: "color", property: "color" },
    { id: "background", glyph: "\u25A3", kind: "color", property: "background-color" },
    { id: "smaller", glyph: "A\u2212", kind: "step", property: "font-size", step: -1 },
    { id: "larger", glyph: "A+", kind: "step", property: "font-size", step: 1 },
    { id: "tighter", glyph: "\u2192\u2190", kind: "step", property: "padding", step: -2 },
    { id: "looser", glyph: "\u2190\u2192", kind: "step", property: "padding", step: 2 },
    { id: "squarer", glyph: "\u25A1", kind: "step", property: "border-radius", step: -2 },
    { id: "rounder", glyph: "\u25CB", kind: "step", property: "border-radius", step: 2 },
    { id: "text", glyph: "\u270E", kind: "text" },
  ];

  function tweakTargets() {
    return noteCard ? noteCard.picks.map((pick) => pick.element).filter((element) => element instanceof Element && element.isConnected) : [];
  }

  function buildTweakRow(card) {
    const row = document.createElement("div");
    row.setAttribute("style", "display:flex;gap:2px;margin-top:6px;padding-top:6px;border-top:1px solid rgba(242,247,247,.14)");
    const buttons = new Map();
    for (const tweak of TWEAKS) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = tweak.glyph;
      button.setAttribute("data-tweak", tweak.id);
      button.setAttribute("style", [
        "flex:none", "min-width:26px", "height:24px", "padding:0 4px", "border:0", "border-radius:6px", "cursor:pointer",
        "background:rgba(242,247,247,.08)", "color:inherit", "font:600 12px/24px system-ui,sans-serif",
      ].join(";"));
      if (tweak.kind === "color") {
        const picker = document.createElement("input");
        picker.type = "color";
        picker.setAttribute("tabindex", "-1");
        picker.setAttribute("style", "position:absolute;width:0;height:0;opacity:0;pointer-events:none");
        picker.addEventListener("input", () => applyTweak(tweak.property, picker.value));
        picker.addEventListener("change", focusNoteField);
        button.addEventListener("click", () => {
          const first = tweakTargets()[0];
          if (first) picker.value = toHexColor(window.getComputedStyle(first).getPropertyValue(tweak.property));
          try { picker.showPicker(); } catch { picker.click(); }
        });
        row.appendChild(picker);
      } else if (tweak.kind === "step") {
        button.addEventListener("click", () => {
          stepTweak(tweak.property, tweak.step);
          focusNoteField();
        });
      } else {
        button.addEventListener("click", startTweakText);
      }
      buttons.set(tweak.id, button);
      row.appendChild(button);
    }
    card.appendChild(row);
    return { row, buttons };
  }

  // The words of the host's language on each button, and the text button only where there are words to edit.
  function refreshTweakRow() {
    if (!noteCard || !noteCard.tweaks) return;
    const labels = noteLabels && noteLabels.tweaks;
    noteCard.tweaks.row.style.display = labels ? "flex" : "none";
    if (!labels) return;
    for (const [id, button] of noteCard.tweaks.buttons) {
      const label = typeof labels[id] === "string" ? labels[id] : "";
      button.setAttribute("title", label);
      button.setAttribute("aria-label", label);
    }
    const targets = tweakTargets();
    const textual = targets.length === 1 && targets[0].childElementCount === 0 && Boolean((targets[0].textContent || "").trim());
    noteCard.tweaks.buttons.get("text").style.display = textual ? "" : "none";
  }

  // A shorthand write can erase a mix of inline longhands and priorities.
  function originalStyles(element, property) {
    const names = property === "padding" ? ["padding-top", "padding-right", "padding-bottom", "padding-left"]
      : property === "border-radius" ? ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"]
      : [property];
    return names.map((name) => ({ name, value: element.style.getPropertyValue(name), priority: element.style.getPropertyPriority(name) }));
  }

  function rememberOriginal(property) {
    const targets = tweakTargets();
    if (!targets.length) return null;
    const entry = tweakState.get(property) || { originals: [] };
    for (const element of targets) {
      if (entry.originals.some((original) => original.element === element)) continue;
      entry.originals.push({
        element,
        from: property === "text" ? element.textContent : window.getComputedStyle(element).getPropertyValue(property),
        to: null,
        editable: element.getAttribute("contenteditable"),
        styles: property === "text" ? [] : originalStyles(element, property),
      });
    }
    tweakState.set(property, entry);
    return entry;
  }

  function applyTweak(property, value) {
    const entry = rememberOriginal(property);
    if (!entry) return;
    for (const original of entry.originals) original.element.style.setProperty(property, value, "important");
    for (const original of entry.originals) original.to = window.getComputedStyle(original.element).getPropertyValue(property);
    layoutNoteCard();
  }

  function stepTweak(property, step) {
    const first = tweakTargets()[0];
    if (!first) return;
    const computed = window.getComputedStyle(first);
    const longhand = property === "padding" ? "padding-top" : property === "border-radius" ? "border-top-left-radius" : property;
    const current = parseFloat(computed.getPropertyValue(longhand)) || 0;
    applyTweak(property, Math.max(0, Math.round(current + step)) + "px");
  }

  function startTweakText() {
    const target = tweakTargets()[0];
    if (!target || tweakEditing) return;
    rememberOriginal("text");
    tweakEditing = target;
    try { target.setAttribute("contenteditable", "plaintext-only"); } catch { target.setAttribute("contenteditable", "true"); }
    target.focus({ preventScroll: true });
    try {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch { /* the words stay as they are */ }
  }

  function isTweakEditingTarget(target) {
    return Boolean(tweakEditing && target instanceof Node && (target === tweakEditing || tweakEditing.contains(target)));
  }

  // Enter keeps the new words, Escape puts the old ones back; the note takes the keyboard again.
  function finishTweakText(keep) {
    const target = tweakEditing;
    if (!target) return;
    tweakEditing = null;
    const entry = tweakState.get("text")?.originals.find((original) => original.element === target);
    if (entry) {
      if (entry.editable === null) target.removeAttribute("contenteditable");
      else target.setAttribute("contenteditable", entry.editable);
      if (keep && target.textContent !== entry.from) entry.to = target.textContent;
      else {
        target.textContent = entry.from;
        tweakState.delete("text");
      }
    }
    layoutNoteCard();
    focusNoteField();
  }

  // The keyboard goes back to the note after a button, so Enter and Escape still answer.
  function focusNoteField() {
    if (noteCard) { try { noteCard.field.focus({ preventScroll: true }); } catch { noteCard.field.focus(); } }
  }

  // What changed, for the note: only what really moved, each short.
  function readTweaks(element) {
    if (tweakEditing) finishTweakText(true);
    const out = [];
    for (const [property, group] of tweakState) {
      const entry = group.originals.find((original) => original.element === element);
      if (!entry || entry.to === null || entry.to === entry.from) continue;
      const limit = property === "text" ? 300 : 80;
      out.push({ property, from: sanitizeText(entry.from, limit) || "", to: sanitizeText(entry.to, limit) || "" });
    }
    return out.slice(0, 8);
  }

  // Kept: the page keeps showing the change, and the next note starts clean.
  function forgetTweaks() {
    if (tweakEditing) finishTweakText(true);
    tweakState = new Map();
  }

  // Dropped: every element shows what it showed before.
  function revertTweaks() {
    if (tweakEditing) finishTweakText(false);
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

  function toHexColor(value) {
    const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(String(value || ""));
    if (!match) return UNKNOWN_COLOR;
    return "#" + [match[1], match[2], match[3]].map((part) => Math.max(0, Math.min(255, Number(part))).toString(16).padStart(2, "0")).join("");
  }
`
}
