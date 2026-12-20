import {
  CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY,
  type CodevalanchePreviewInspectorHostMessage,
} from "./workspacePreviewInspectorProtocol.ts"
import { buildCodevalanchePreviewInspectorDiagnosticsScript } from "./workspacePreviewInspectorDiagnostics.ts"
import { buildCodevalanchePreviewInspectorElementDescriptionScript } from "./workspacePreviewInspectorElementDescription.ts"
import { buildCodevalanchePreviewInspectorNoteScript } from "./workspacePreviewInspectorNote.ts"
import { buildCodevalanchePreviewInspectorCaptureScript } from "./workspacePreviewInspectorCapture.ts"
import { buildCodevalanchePreviewInspectorSourceScript } from "./workspacePreviewInspectorSource.ts"
import { buildCodevalanchePreviewInspectorTweaksScript } from "./workspacePreviewInspectorTweaks.ts"

const PREVIEW_INSPECTOR_SCRIPT_MARKER = "data-codevalanchev2-preview-inspector"

/**
 * The page-side entry the host calls when it cannot `postMessage`: a native
 * tab receives host messages as script (`userBrowser.evalScript`), and that
 * script hands the message to this function. Installed by the overlay in
 * both transports; in the preview iframe the message listener is what runs.
 */
export const CODEVALANCHE_PREVIEW_INSPECTOR_RECEIVE_KEY = "__codevalanchev2PreviewInspectorReceive"

/**
 * The relay the shell installs in every native tab before any page script
 * runs (`window/user_browser_windows.rs`). When it exists, the overlay posts
 * through it instead of to a parent window it does not have.
 */
export const CODEVALANCHE_PREVIEW_INSPECTOR_NATIVE_RELAY_KEY = "__codevalancheInspector"

/**
 * One host message, as a script the shell evaluates in a native tab. The
 * message is the same object the preview iframe receives by `postMessage`;
 * only the road differs. A tab the overlay is not installed in ignores it.
 */
export function buildCodevalanchePreviewInspectorHostMessageScript(
  message: CodevalanchePreviewInspectorHostMessage,
) {
  const literal = JSON.stringify(message)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
  return `(() => {
  const receive = window[${JSON.stringify(CODEVALANCHE_PREVIEW_INSPECTOR_RECEIVE_KEY)}];
  if (typeof receive === "function") receive(${literal});
})();`
}

export function buildCodevalanchePreviewInspectorDetailsScript() {
  return [
    buildCodevalanchePreviewInspectorElementDescriptionScript(),
    buildCodevalanchePreviewInspectorSourceScript(),
    buildCodevalanchePreviewInspectorNoteScript(),
    buildCodevalanchePreviewInspectorTweaksScript(),
  ].join("")
}

// The source is independent of page, project and user. Only cache this immutable string.
let overlayScript: string | undefined

// One closure. DOM visibility, element descriptions, screenshots and page
// diagnostics are spliced in here as script text.
export function buildCodevalanchePreviewInspectorOverlayScript() {
  return overlayScript ??= `(() => {
  const MESSAGE_KEY = ${JSON.stringify(CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY)};
  const INSTALL_KEY = "__codevalanchev2PreviewInspectorInstalled";
  const RECEIVE_KEY = ${JSON.stringify(CODEVALANCHE_PREVIEW_INSPECTOR_RECEIVE_KEY)};
  const NATIVE_RELAY_KEY = ${JSON.stringify(CODEVALANCHE_PREVIEW_INSPECTOR_NATIVE_RELAY_KEY)};
  const OVERLAY_ATTRIBUTE = "data-codevalanchev2-preview-inspector-overlay";
  const CAPTURE_MAX_PINS = 8;
  // A press that travels farther than this before its release draws a box.
  const BOX_DRAG_THRESHOLD_PX = 6;
  // The last picks, kept so that a crop and a marker are of the element that
  // was picked, as it was then, and not of whatever its selector names later.
  const PICK_MEMORY = 16;
  // A crop frozen at a pick waits this long for the host to ask for it.
  const FROZEN_CROP_TTL_MS = 30000;
  if (window[INSTALL_KEY]) return;
  window[INSTALL_KEY] = true;

  let enabled = false;
  let previewKey = null;
  let diagnosticDocumentKey = null;
  let hoverOverlay = null;
  let selectedOverlay = null;
  let hoverTooltip = null;
  let selectedElement = null;
  let hoverTarget = null;
  let hoverPaintScheduled = false;
  // The element a press just picked. The click that follows the same press is
  // swallowed instead of picking a second time; a click with no press before it
  // (a synthetic click, a key on a focused link) picks on its own.
  let pressPicked = false;
  // The press under way: where it started, what it picks if it stays put
  // (chosen and described at the press), and the box once it travelled.
  let pendingPress = null;
  let boxOverlay = null;
  let hoverPoint = null;
  // The last pick (its element and id) and where the press that made it was:
  // the arrow keys move from it, and down follows the point back.
  let lastPickElement = null;
  let lastPickId = null;
  let lastPressPoint = null;
  // Said by the host (set_enabled.screenshots): a crop will be asked for each
  // pick, so the page is cloned the moment it is picked, not when asked.
  let screenshotsOnPick = false;
  let pickSequence = 0;
  const picks = new Map();
  // The chips the host asked to number (set_pins): one marker per element
  // still waiting in the chat composer, re-laid out on scroll, resize and DOM
  // change. The host owns their numbers.
  let pins = [];
  let overlayStyle = null;
  const pinBadges = new Map();
  // What each marker last showed. A layout writes a marker only when this
  // changes: every write is a DOM mutation the page-wide observer sees, and a
  // marker rewritten on every layout kept a layout scheduled on every frame.
  const pinBadgeSignatures = new WeakMap();
  let pinLayoutScheduled = false;
  // Every decoration this overlay paints - the hover and selection outlines,
  // the numbered markers, and the rectangle burnt into the crop the agent
  // receives - is the single Codevalanche accent (BRAND-SPEC-20260905 section
  // 3) with its dark ink (13.84:1). The page underneath belongs to the user
  // and can be any colour: the outlines add a faint accent tint, the markers a
  // single fine ring and a soft shadow (--bg #0C1518).
  const ACCENT = "#66EFE6";
  const ACCENT_INK = "#05100F";
  const ACCENT_RGB = "102, 239, 230";
  const RING_RGB = "12, 21, 24";

  // The overlay's easing steps aside when the reader asked for less motion.
  function ensureOverlayStyle() {
    if (overlayStyle) return overlayStyle;
    const node = document.createElement("style");
    node.setAttribute("data-codevalanchev2-preview-inspector-overlay", "style");
    node.textContent = [
      "@media (prefers-reduced-motion: reduce) {",
      "[data-codevalanchev2-preview-inspector-overlay] { transition: none !important; } }",
    ].join(" ");
    document.documentElement.appendChild(node);
    overlayStyle = node;
    return node;
  }

  // Annotation wave 1, the real picture: while the shell takes its picture of
  // the tab, the overlay's own marks are off the screen. Never for long: a
  // host that never says "quiet: false" gets them back on its own.
  let quietStyle = null;
  let quietTimer = 0;
  function setQuiet(quiet, requestId, box) {
    window.clearTimeout(quietTimer);
    if (!quiet) {
      if (quietStyle) quietStyle.remove();
      quietStyle = null;
      if (noteCard) noteCard.host.style.visibility = "";
      return;
    }
    if (!quietStyle) {
      quietStyle = document.createElement("style");
      quietStyle.setAttribute(OVERLAY_ATTRIBUTE, "quiet");
      quietStyle.textContent = "[" + OVERLAY_ATTRIBUTE + "]:not([" + OVERLAY_ATTRIBUTE + "=note]){visibility:hidden !important}";
      document.documentElement.appendChild(quietStyle);
    }
    // The note stays where the person is typing, unless it covers the picture.
    if (noteCard && box && typeof box === "object") {
      const card = noteCard.host.getBoundingClientRect();
      const covers = card.width > 0 && card.left < box.left + box.width && card.left + card.width > box.left &&
        card.top < box.top + box.height && card.top + card.height > box.top;
      if (covers) noteCard.host.style.visibility = "hidden";
    }
    quietTimer = window.setTimeout(() => setQuiet(false, null, null), 1500);
    if (!requestId) return;
    // Two frames: the one that drops the marks, and the one after it.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => post({ type: "quiet_ready", requestId })));
  }

  // Annotation wave 2: the page's last problems, so a pick can say what went
  // wrong around it (a minute back, a few, already redacted by diagnostics).
  const recentProblems = [];
  function rememberProblem(message) {
    const text = message.type === "runtime_error" ? message.message : (message.diagnostic && message.diagnostic.level === "error" ? message.diagnostic.message : null);
    if (typeof text !== "string" || !text) return;
    recentProblems.push({ at: Date.now(), text: text.slice(0, 160) });
    if (recentProblems.length > 6) recentProblems.shift();
  }
  function readRecentProblems() {
    const since = Date.now() - 60000;
    const seen = [];
    for (let index = recentProblems.length - 1; index >= 0 && seen.length < 3; index -= 1) {
      const problem = recentProblems[index];
      if (problem.at >= since && seen.indexOf(problem.text) === -1) seen.push(problem.text);
    }
    return seen.length ? seen : null;
  }
  // Requests the page made in the last minute that the server refused, from
  // the browser's own timing list: nothing on the page is patched for it.
  function readFailedRequests() {
    try {
      const since = performance.now() - 60000;
      const out = [];
      const entries = performance.getEntriesByType("resource");
      for (let index = entries.length - 1; index >= 0 && out.length < 3; index -= 1) {
        const entry = entries[index];
        const status = typeof entry.responseStatus === "number" ? entry.responseStatus : 0;
        if (entry.startTime < since || status < 400) continue;
        let where = entry.name;
        try { const address = new URL(entry.name, window.location.href); where = (address.origin === window.location.origin ? "" : address.host) + address.pathname; } catch { /* kept as named */ }
        out.push(sanitizeText(String(status) + " " + where, 160));
      }
      return out.length ? out : null;
    } catch {
      return null;
    }
  }
  // Where the element sits: its parent, and which of its parent's children it is.
  function readParentPlace(element) {
    const parent = element.parentElement;
    if (!parent || parent === document.documentElement) return null;
    const classes = (parent.getAttribute("class") || "").trim().split(/\\s+/).filter(Boolean).slice(0, 2);
    const name = parent.tagName.toLowerCase() + (parent.id ? "#" + parent.id : "") + (classes.length ? "." + classes.join(".") : "");
    const siblings = Array.from(parent.children).filter((child) => !isOverlayNode(child));
    const place = siblings.indexOf(element) + 1;
    return sanitizeText(siblings.length > 1 && place > 0 ? name + ", child " + place + " of " + siblings.length : name, 120);
  }

  function post(message) {
    if (message.type === "runtime_error" || message.type === "preview_diagnostic") rememberProblem(message);
    const frame = { [MESSAGE_KEY]: true, ...message };
    if (diagnosticDocumentKey && (message.type === "preview_diagnostic" || message.type === "runtime_error")) {
      frame.documentKey = diagnosticDocumentKey;
    }
    try {
      // A native tab has no host parent; the shell's relay is its way back.
      // The frame is the same in both transports.
      const relay = window[NATIVE_RELAY_KEY];
      if (relay && typeof relay.post === "function") {
        relay.post(frame);
        return;
      }
      window.parent.postMessage(frame, "*");
    } catch {
      // Preview inspection is evidence-only and must never break the preview.
    }
  }

  function ensureOverlay(kind) {
    const current = kind === "selected" ? selectedOverlay : hoverOverlay;
    if (current) return current;
    const node = document.createElement("div");
    node.setAttribute("data-codevalanchev2-preview-inspector-overlay", kind);
    ensureOverlayStyle();
    node.style.position = "fixed";
    node.style.pointerEvents = "none";
    node.style.zIndex = kind === "selected" ? "2147483647" : "2147483646";
    // One fine accent stroke and a faint accent tint, no rings around it: the
    // grey ring outside a teal ring read as a double border (owner, 5 Dec 2026).
    node.style.border = (kind === "selected" ? "2px" : "1.5px") + " solid " + ACCENT;
    node.style.background = "rgba(" + ACCENT_RGB + ", " + (kind === "selected" ? "0.06" : "0.1") + ")";
    node.style.boxShadow = kind === "selected" ? "0 0 0 9999px rgba(" + RING_RGB + ", 0.18)" : "none";
    node.style.borderRadius = "4px";
    node.style.transition = "left 80ms linear, top 80ms linear, width 80ms linear, height 80ms linear";
    document.documentElement.appendChild(node);
    if (kind === "selected") selectedOverlay = node;
    else hoverOverlay = node;
    return node;
  }

  // The hover label is a compact tooltip at the host's UI size: 12px text,
  // small padding (owner report 17, 2026-10-07: it was drawn at 18-20px with
  // 16px padding and read as if zoomed). Its size is then held to the host's
  // pixels whatever scales the page - the Fit scale of the preview frame, a
  // browser zoom of a native tab, a pinch, a zoom on the page's root.
  function ensureTooltip() {
    if (hoverTooltip) return hoverTooltip;
    const node = document.createElement("div");
    node.setAttribute("data-codevalanchev2-preview-inspector-overlay", "tooltip");
    node.style.position = "fixed";
    node.style.zIndex = "2147483647";
    node.style.pointerEvents = "none";
    node.style.display = "none";
    node.style.boxSizing = "border-box";
    node.style.maxWidth = "280px";
    node.style.border = "1px solid rgba(15, 23, 42, 0.14)";
    node.style.borderRadius = "6px";
    node.style.background = "rgba(255, 255, 255, 0.97)";
    node.style.boxShadow = "0 4px 14px rgba(15, 23, 42, 0.16)";
    node.style.color = "#0f172a";
    node.style.font = "500 12px/1.4 system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    node.style.letterSpacing = "normal";
    node.style.textTransform = "none";
    node.style.padding = "4px 8px";
    node.style.transformOrigin = "0 0";
    document.documentElement.appendChild(node);
    hoverTooltip = node;
    return node;
  }

  // How the host shows this page (set_enabled.display): its own pixel ratio,
  // and the scale it draws the page frame at (the preview tab's Fit).
  let hostDisplay = null;

  function readRootZoom() {
    const root = document.documentElement;
    if (typeof root.currentCSSZoom === "number" && root.currentCSSZoom > 0) return root.currentCSSZoom;
    const zoom = parseFloat(window.getComputedStyle(root).zoom);
    return zoom > 0 ? zoom : 1;
  }

  // One tooltip pixel per host pixel: undo every scale between this page's CSS
  // pixels and the screen that the host's own UI does not share.
  function readTooltipScale() {
    const pageRatio = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const hostRatio = hostDisplay && hostDisplay.devicePixelRatio > 0 ? hostDisplay.devicePixelRatio : pageRatio;
    const frameScale = hostDisplay && hostDisplay.frameScale > 0 ? hostDisplay.frameScale : 1;
    const pinch = window.visualViewport && window.visualViewport.scale > 0 ? window.visualViewport.scale : 1;
    const scale = hostRatio / (pageRatio * frameScale * pinch * readRootZoom());
    return Number.isFinite(scale) ? Math.min(4, Math.max(0.25, scale)) : 1;
  }

  function hideOverlay(kind) {
    const node = kind === "selected" ? selectedOverlay : hoverOverlay;
    if (node) node.style.display = "none";
    if (kind === "hover" && hoverTooltip) hoverTooltip.style.display = "none";
  }

  // Any part of the element inside the viewport. An element scrolled out of
  // view shows no badge: a badge clamped to the edge sat on whatever was
  // there instead, and read as a pin on the wrong element.
  // H-A5: a target inside an inner scroller can sit in the viewport while
  // its scroller has clipped it away entirely; the marker lives outside that
  // scroller and is not clipped with it. Walk only this element's ancestors
  // (no document-wide pass) and hide when a clipping ancestor leaves no
  // overlap on an axis it clips. Fixed and absolute targets escape the
  // ancestors that are not their containing block; the root and body are
  // the viewport, already checked. Overflow does not apply to inline,
  // display:contents or table row/column boxes: their computed overflow can
  // read hidden (Tailwind truncate on a span) while they clip nothing and
  // report a zero client box, so they are never a clip.
  function isRectClippedAway(element, rect) {
    if (!element || !element.parentElement) return false;
    let position = window.getComputedStyle(element).position;
    if (position === "fixed") return false;
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      const containing = position !== "absolute" || style.position !== "static";
      if (containing) {
        const clipBox = !/^(inline|contents|table-(row|row-group|header-group|footer-group|column|column-group))$/.test(style.display);
        const clipsX = clipBox && style.overflowX !== "visible";
        const clipsY = clipBox && style.overflowY !== "visible";
        if (clipsX || clipsY) {
          const box = node.getBoundingClientRect();
          const left = box.left + node.clientLeft;
          const top = box.top + node.clientTop;
          if (clipsX && (rect.left + rect.width <= left || rect.left >= left + node.clientWidth)) return true;
          if (clipsY && (rect.top + rect.height <= top || rect.top >= top + node.clientHeight)) return true;
        }
        if (style.position === "fixed") return false;
        position = style.position === "absolute" ? "absolute" : "";
      }
    }
    return false;
  }

  function isRectInViewport(rect) {
    return rect.width + rect.height > 0 &&
      rect.top + rect.height > 0 && rect.left + rect.width > 0 &&
      rect.top < window.innerHeight && rect.left < window.innerWidth;
  }

  function paintOverlay(kind, element, evidence) {
    if (!element || element === document.documentElement || element === document.body) {
      hideOverlay(kind);
      return;
    }
    const rect = element.getBoundingClientRect();
    const node = ensureOverlay(kind);
    node.style.display = "block";
    // Not clamped: the outline follows the element off the edge rather than
    // piling up against it.
    node.style.left = rect.left + "px";
    node.style.top = rect.top + "px";
    node.style.width = Math.max(0, rect.width) + "px";
    node.style.height = Math.max(0, rect.height) + "px";
    if (kind === "selected") {
      hideOverlay("hover");
    } else if (evidence) {
      paintTooltip(rect, evidence);
    }
  }

  function isOverlayNode(node) {
    const element = node instanceof Element ? node : node && node.parentElement;
    return element instanceof Element && Boolean(element.closest("[" + OVERLAY_ATTRIBUTE + "]"));
  }
${buildCodevalanchePreviewInspectorCaptureScript()}
  // The pick is reported when the press is released; its crop is rendered
  // only for a host that will ask for it (set_enabled.screenshots, then
  // capture_pins). Cloning the whole page with every computed style on each
  // click cost the page a stall, and did it even for a person who chose never
  // to send screenshots.
  //
  // A pick carries a pickId: the host names it when it asks for the crop and
  // draws the number, so both are of this element as it was picked. A box
  // pick also carries the box, in the page's viewport pixels.
  //
  // Options (annotation wave 1): replacesPickId - the pick this one moves
  // (the arrow keys), keepNote - the open note stays with it, extend - one
  // more element under the open note (Shift+click), quote - the words marked
  // (Alt+drag).
  function selectElement(element, described, box, options) {
    // The page's own background is not an element anyone means to mark.
    if (!(element instanceof Element) || element === document.documentElement || element === document.body) return;
    const choice = options || {};
    selectedElement = element;
    const evidence = described || buildEvidence(selectedElement);
    if (box) evidence.box = { left: box.left, top: box.top, width: box.width, height: box.height };
    if (choice.quote) evidence.quote = choice.quote;
    if (choice.replacesPickId) evidence.replacesPickId = choice.replacesPickId;
    evidence.pickId = rememberPick(element, box);
    lastPickElement = element;
    lastPickId = evidence.pickId;
    paintOverlay("selected", selectedElement, evidence);
    post({ type: "element_selected", evidence });
    if (noteLabels) {
      if (choice.extend && extendNoteCard(evidence.pickId, element)) {
        // The open note now covers this element too.
      } else {
        if (!choice.keepNote) closeNoteCard(true);
        openNoteCard(evidence.pickId, element, Boolean(choice.keepNote));
      }
    }
    // React 19 keeps where an element was written only as a stack: its file
    // and line arrive a moment after the pick, read from the module's map.
    if (!evidence.sourceLocation) {
      const pickId = evidence.pickId;
      void resolveSourceLocationAsync(element).then((sourceLocation) => {
        if (sourceLocation) post({ type: "element_source", pickId, sourceLocation });
      }).catch(() => undefined);
    }
  }

  // A press is decided at its release: a press that stayed put picks what a
  // person could see under it (chosen and described at the press, before
  // anything could move), a press that travelled drew a box.
  function beginPress(event) {
    // Inside an open shadow root, what shows there: a component's own button, not its host.
    const element = deepElementFromPoint(resolvePointTarget(event.target, event.clientX, event.clientY), event.clientX, event.clientY);
    const pickable = element instanceof Element && element !== document.documentElement && element !== document.body;
    lastPressPoint = { x: event.clientX, y: event.clientY };
    pendingPress = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      element: pickable ? element : null,
      evidence: pickable ? buildEvidence(element) : null,
      box: null,
      // Shift+click: one more element under the open note. Alt+drag: words, not an element.
      extend: Boolean(event.shiftKey),
      textStart: event.altKey ? caretFromPoint(event.clientX, event.clientY) : null,
      textRange: null,
    };
    hideOverlay("hover");
    if (pickable) {
      selectedElement = element;
      paintOverlay("selected", element);
    }
  }

  function trackPress(event) {
    const press = pendingPress;
    if (!press || event.pointerId !== press.pointerId) return false;
    if (!press.box && !press.textRange && Math.hypot(event.clientX - press.x, event.clientY - press.y) < BOX_DRAG_THRESHOLD_PX) return false;
    if (press.textStart) {
      press.textRange = rangeBetween(press.textStart, caretFromPoint(event.clientX, event.clientY));
      selectedElement = null;
      hideOverlay("selected");
      paintTextRange(press.textRange);
      return true;
    }
    const left = clampNumber(Math.min(press.x, event.clientX), 0, window.innerWidth);
    const top = clampNumber(Math.min(press.y, event.clientY), 0, window.innerHeight);
    const right = clampNumber(Math.max(press.x, event.clientX), 0, window.innerWidth);
    const bottom = clampNumber(Math.max(press.y, event.clientY), 0, window.innerHeight);
    press.box = { left, top, width: right - left, height: bottom - top };
    selectedElement = null;
    hideOverlay("selected");
    paintBox(press.box);
    return true;
  }

  function finishPress() {
    const press = pendingPress;
    pendingPress = null;
    hideBox();
    hideTextRange();
    if (!press || !enabled) return;
    const extend = press.extend;
    if (press.textRange) {
      const marked = readRangeEvidence(press.textRange);
      if (marked) selectElement(marked.element, null, marked.box, { quote: marked.quote, extend });
      return;
    }
    // A box with no area is a press that slid: it picks what it was pressed on.
    if (press.box && press.box.width >= 2 && press.box.height >= 2) {
      const element = resolveBoxTarget(press.box);
      if (element) selectElement(element, null, press.box, { extend });
      return;
    }
    if (press.element) selectElement(press.element, press.evidence, null, { extend });
  }

  function cancelPress() {
    pendingPress = null;
    hideBox();
    hideTextRange();
  }

  // Built from nodes, not markup: a page that enforces Trusted Types refuses
  // innerHTML, and the tooltip must not take the overlay down with it.
  function appendTooltipText(parent, text, style) {
    const node = document.createElement("span");
    node.setAttribute("style", style);
    node.textContent = String(text || "");
    parent.appendChild(node);
    return node;
  }

  function paintTooltip(rect, evidence) {
    const tooltip = ensureTooltip();
    const rows = [
      ["Color", evidence.style && evidence.style.color ? evidence.style.color : null],
      ["Font", formatFontValue(evidence.style)],
    ].filter((row) => row[1]);
    const signature = [evidence.tagName, Math.round(rect.width), Math.round(rect.height)]
      .concat(rows.map((row) => row[1])).join("|");
    if (tooltip.getAttribute("data-signature") !== signature) {
      tooltip.setAttribute("data-signature", signature);
      tooltip.replaceChildren();
      const heading = document.createElement("div");
      heading.setAttribute("style", "display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-size:12px;line-height:16px;");
      appendTooltipText(heading, evidence.tagName, "font-weight:600;");
      appendTooltipText(heading, Math.round(rect.width) + "x" + Math.round(rect.height), "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:#475569;");
      tooltip.appendChild(heading);
      for (const row of rows) {
        const line = document.createElement("div");
        line.setAttribute("style", "display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;margin-top:2px;font-size:11px;line-height:15px;");
        appendTooltipText(line, row[0], "color:#64748b;");
        appendTooltipText(line, row[1], "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;");
        tooltip.appendChild(line);
      }
    }
    tooltip.style.transform = "scale(" + readTooltipScale() + ")";
    tooltip.style.display = "block";
    // Beside the element, not on it: above when there is room, else below,
    // and inside the window either way. The size read here is the drawn one.
    const box = tooltip.getBoundingClientRect();
    const gap = 6;
    const margin = 4;
    let top = rect.top - box.height - gap;
    if (top < margin) top = rect.bottom + gap;
    if (top + box.height > window.innerHeight - margin) {
      top = Math.max(margin, Math.min(rect.top - box.height - gap, window.innerHeight - box.height - margin));
    }
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - box.width - margin));
    tooltip.style.left = Math.round(left) + "px";
    tooltip.style.top = Math.round(top) + "px";
  }

${buildCodevalanchePreviewInspectorDetailsScript()}
  function buildEvidence(element) {
    const rect = element.getBoundingClientRect();
    const componentHost = element.closest("[data-codevalanche-component-id]");
    const sourceHost = element.closest("[data-codevalanche-source]");
    const computed = window.getComputedStyle(element);
    return {
      selector: buildSelector(element),
      tagName: element.tagName.toLowerCase(),
      text: sanitizeText(readVisibleText(element), 120),
      ariaLabel: sanitizeText(element.getAttribute("aria-label"), 80),
      componentId: componentHost ? sanitizeText(componentHost.getAttribute("data-codevalanche-component-id"), 80) : null,
      sourceBinding: sourceHost ? sanitizeText(sourceHost.getAttribute("data-codevalanche-source"), 160) : null,
      role: sanitizeText(element.getAttribute("role"), 40),
      id: sanitizeText(element.id, 80),
      className: sanitizeText(element.getAttribute("class"), 120),
      pageRoute: window.location.pathname + window.location.search + window.location.hash,
      previewKey: previewKey,
      // 1.1.36, bug 12: what the composer's popover and the agent's turn show, as the browser's own inspector names it.
      component: readComponentName(element),
      // Annotation wave 1: where the element was written, the components it
      // sits in and the nearest one's simple props, when the page keeps them.
      sourceLocation: readSourceLocation(element),
      componentStack: readComponentStack(element),
      props: readComponentProps(element),
      attributes: readAttributes(element),
      // Annotation wave 2: a little of what is around it (the host keeps this for the project's own pages only).
      parent: readParentPlace(element),
      pageErrors: readRecentProblems(),
      failedRequests: readFailedRequests(),
      style: {
        backgroundColor: sanitizeText(computed.backgroundColor, 80), color: sanitizeText(computed.color, 80), fontFamily: sanitizeText(computed.fontFamily, 120),
        fontSize: sanitizeText(computed.fontSize, 40), fontWeight: sanitizeText(computed.fontWeight, 40), lineHeight: sanitizeText(computed.lineHeight, 40),
        border: sanitizeText(computed.border, 120), borderRadius: sanitizeText(computed.borderRadius, 80), display: sanitizeText(computed.display, 40), gap: sanitizeText(computed.gap, 40),
        margin: sanitizeText(computed.margin, 80), padding: sanitizeText(computed.padding, 80), textAlign: sanitizeText(computed.textAlign, 40),
        position: sanitizeText(computed.position, 40), flexDirection: sanitizeText(computed.flexDirection, 40), justifyContent: sanitizeText(computed.justifyContent, 40),
        alignItems: sanitizeText(computed.alignItems, 40), width: sanitizeText(computed.width, 40), height: sanitizeText(computed.height, 40),
      },
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
    };
  }

  // The React component the element belongs to, when the page keeps names (a development build): the nearest named function or class above its fiber.
  // The framework's own wrappers (Next's routers and boundaries) are not a name anyone wrote.
  function readComponentName(element) {
    try { let fiber = readReactFiber(element);
      for (let depth = 0; fiber && depth < 80; depth += 1, fiber = fiber.return) { const own = readFiberName(fiber); if (own) return sanitizeText(own, 80); }
    } catch { /* a page that guards its own objects has no name to give */ }
    return null; }
  // The element's own attributes but class and style (shown apart) and the overlay's markers: a few, each short.
  function readAttributes(element) { const out = []; for (const attribute of Array.from(element.attributes || [])) { if (attribute.name === "class" || attribute.name === "style" || attribute.name.startsWith("data-codevalanche")) continue; out.push({ name: sanitizeText(attribute.name, 40), value: sanitizeText(attribute.value, 120) || "" }); if (out.length >= 12) break; } return out; }

  // The tweak buttons' names, in the person's language; none: no tweak row.
  function readTweakLabels(value) {
    if (!value || typeof value !== "object") return null;
    const out = {};
    for (const key of ["color", "background", "smaller", "larger", "tighter", "looser", "squarer", "rounder", "text"]) {
      out[key] = typeof value[key] === "string" ? sanitizeText(value[key], 60) || "" : "";
    }
    return out;
  }

  function isInspectable(target) {
    // Words being edited in place (annotation wave 2) are the person's to click into.
    return target instanceof Element && !isOverlayNode(target) && !isTweakEditingTarget(target);
  }

  // What the hover outline's tooltip needs, and nothing more: the full
  // evidence (a unique selector, every style) is built only for a pick.
  function describeHover(element) {
    const computed = window.getComputedStyle(element);
    return {
      tagName: element.tagName.toLowerCase(),
      style: {
        color: sanitizeText(computed.color, 80),
        fontFamily: sanitizeText(computed.fontFamily, 120),
        fontSize: sanitizeText(computed.fontSize, 40),
      },
    };
  }

  function receiveHostMessage(data) {
    if (!data || data[MESSAGE_KEY] !== true) return;
    if (data.type === "clear_selection") {
      hideOverlay("hover");
      hideOverlay("selected");
      selectedElement = null;
      return;
    }
    if (data.type === "set_pins") {
      pins = Array.isArray(data.pins)
        ? data.pins.filter((pin) =>
          pin && typeof pin.id === "string" && typeof pin.selector === "string" && typeof pin.number === "number")
        : [];
      // Picks a removed or sent chip held go back to the ordinary bound.
      trimPicks();
      layoutPins();
      return;
    }
    if (data.type === "set_quiet") {
      setQuiet(data.quiet === true, typeof data.requestId === "string" ? data.requestId.slice(0, 120) : null, data.box);
      return;
    }
    if (data.type === "capture_pins") {
      if (typeof data.requestId !== "string" || !Array.isArray(data.pins)) return;
      void captureRequestedPins(data.requestId, data.pins);
      return;
    }
    if (data.type !== "set_enabled") return;
    enabled = data.enabled === true;
    previewKey = typeof data.previewKey === "string" ? data.previewKey : null;
    diagnosticDocumentKey = typeof data.documentKey === "string" ? data.documentKey : null;
    const display = data.display;
    hostDisplay = display && typeof display === "object" &&
      typeof display.devicePixelRatio === "number" && typeof display.frameScale === "number"
      ? { devicePixelRatio: display.devicePixelRatio, frameScale: display.frameScale }
      : hostDisplay;
    if (typeof data.screenshots === "boolean") screenshotsOnPick = data.screenshots;
    // The note card's words, in the person's language: only where the host allows a note on the page.
    const notes = data.notes;
    noteLabels = enabled && notes && typeof notes === "object" && typeof notes.placeholder === "string"
      ? { placeholder: sanitizeText(notes.placeholder, 120) || "", hint: sanitizeText(notes.hint, 200) || "", tweaks: readTweakLabels(notes.tweaks) }
      : null;
    if (!noteLabels) closeNoteCard(true);
    if (!enabled) {
      cancelPress();
      hideOverlay("hover");
      hideOverlay("selected");
      selectedElement = null;
    }
    layoutPins();
  }

  // The preview iframe hears the host (CV-026: only the parent window) by postMessage;
  // a native tab hears it as a script that calls the same function.
  window.addEventListener("message", (event) => { if (event.source === window.parent) receiveHostMessage(event.data); });
  try {
    Object.defineProperty(window, RECEIVE_KEY, { value: receiveHostMessage, configurable: true });
  } catch {
    // A page that sealed its window keeps the message road only.
  }

  // Escape belongs to the preview too: the pointer lives inside this frame while
  // the user is picking an element, so the host would never see the key.
  // Annotation wave 1: the browser-annotate chord (Ctrl+Shift+X) while the
  // page has the keyboard; the host could not hear it. Not with Alt: on some
  // keyboards Ctrl+Alt is AltGr and types a letter. In annotate mode the chord
  // is the overlay's; outside it the page's own use of the chord comes first.
  function isAnnotateChord(event) {
    return (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && (event.code === "KeyX" || String(event.key).toLowerCase() === "x");
  }
  window.addEventListener("keydown", (event) => {
    if (enabled || !isAnnotateChord(event) || event.defaultPrevented || event.repeat) return;
    post({ type: "toggle_annotate" });
  });
  window.addEventListener("keydown", (event) => {
    if (enabled && isAnnotateChord(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) post({ type: "toggle_annotate" });
      return;
    }
    if (!enabled) return;
    // Words edited in place: Enter keeps them, Escape puts them back, the rest
    // types; the page's own key handlers do not hear any of it.
    if (tweakEditing && typeof event.composedPath === "function" && event.composedPath().indexOf(tweakEditing) !== -1) {
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Escape") {
        event.preventDefault();
        finishTweakText(event.key === "Enter");
      } else if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
        // A button's own Space presses it instead of typing: here it types.
        event.preventDefault();
        try { document.execCommand("insertText", false, " "); } catch { /* no space */ }
      }
      event.stopImmediatePropagation();
      return;
    }
    // The note's own keys are the note's (handled on its field).
    if (noteCard && typeof event.composedPath === "function" && event.composedPath().indexOf(noteCard.host) !== -1) return;
    if (event.key === "Escape" && isNoteCardOpen()) {
      closeNoteCard(false);
      event.preventDefault();
      return;
    }
    // The arrow keys move the last pick up to its parent or down to its child.
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.altKey && !event.ctrlKey && !event.metaKey && lastPickElement && lastPickElement.isConnected) {
      if (navigatePick(event.key === "ArrowUp" ? "parent" : "child")) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (event.key === "Escape") {
      cancelPress();
      hideOverlay("hover");
      hideOverlay("selected");
      selectedElement = null;
      post({ type: "selection_cleared" });
    }
  }, true);

  // The hover outline is painted at most once per frame, and nothing is sent
  // anywhere: no host reads a hover, and on a native tab every one of them
  // crossed the shell's IPC. It outlines what a press there would pick: what a
  // person can see at the pointer.
  window.addEventListener("pointermove", (event) => {
    if (!enabled || pendingPress || !isInspectable(event.target)) return;
    hoverTarget = event.target;
    hoverPoint = { x: event.clientX, y: event.clientY };
    if (hoverPaintScheduled) return;
    hoverPaintScheduled = true;
    window.requestAnimationFrame(() => {
      hoverPaintScheduled = false;
      const target = hoverTarget;
      const point = hoverPoint;
      if (!enabled || pendingPress || !(target instanceof Element) || !target.isConnected || !isInspectable(target) || !point) return;
      const shown = deepElementFromPoint(resolvePointTarget(target, point.x, point.y), point.x, point.y);
      if (!(shown instanceof Element)) {
        hideOverlay("hover");
        return;
      }
      paintOverlay("hover", shown, describeHover(shown));
    });
  }, true);

  // THE PRESS IS THE PICK. Picking on "click" alone lost first clicks: a page
  // whose own pointerdown/mousedown handlers re-render, move focus or open a
  // menu changed the DOM under the pointer before the click was synthesized,
  // and a click that is never synthesized (the press and the release landing
  // on different nodes) picked nothing at all. The overlay now takes the
  // primary press itself, in the capture phase, before any page handler, and
  // the whole press - down, up and the click that follows - never reaches the
  // page while annotate mode is on. What it picks is chosen at the press; it
  // is reported at the release, because a press that travels draws a box
  // (owner, 14 Oct 2026: "drew a box over the lower part of the screen").
  function swallow(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  window.addEventListener("pointerdown", (event) => {
    if (!enabled || !isInspectable(event.target)) return;
    swallow(event);
    if (event.button !== 0) return;
    pressPicked = true;
    // A press whose release never arrived is decided before the next begins.
    finishPress();
    beginPress(event);
  }, true);
  // While a box is being drawn the drag is the overlay's: the page does not see it.
  for (const type of ["pointermove", "mousemove"]) {
    window.addEventListener(type, (event) => {
      if (!enabled || !pendingPress) return;
      const drawing = type === "pointermove" ? trackPress(event) : Boolean(pendingPress.box);
      if (drawing) swallow(event);
    }, true);
  }
  for (const type of ["mousedown", "pointerup", "mouseup", "dblclick", "auxclick"]) {
    window.addEventListener(type, (event) => {
      if (type === "pointerup" && pendingPress && event.pointerId === pendingPress.pointerId) {
        swallow(event);
        trackPress(event);
        finishPress();
        window.setTimeout(() => { pressPicked = false; }, 0);
        return;
      }
      if (!enabled || !isInspectable(event.target)) return;
      swallow(event);
      // The click this release produces is dispatched in the same task; a
      // later click with no press of its own picks on its own.
      if (type === "pointerup" && pressPicked) window.setTimeout(() => { pressPicked = false; }, 0);
    }, true);
  }
  // A press the browser took back (a touch that became a scroll) picks what
  // it was pressed on, as it always did; a box it was drawing is dropped.
  window.addEventListener("pointercancel", (event) => {
    if (pendingPress && event.pointerId === pendingPress.pointerId) {
      pendingPress.box = null;
      finishPress();
    }
    pressPicked = false;
  }, true);
  // The window lost the pointer mid-press (another window took focus): a box
  // is dropped, a press picks what it was pressed on.
  window.addEventListener("blur", () => {
    if (!pendingPress) return;
    if (pendingPress.box) cancelPress();
    else finishPress();
  });

  window.addEventListener("click", (event) => {
    if (!enabled || !isInspectable(event.target)) return;
    swallow(event);
    if (pressPicked) {
      pressPicked = false;
      return;
    }
    selectElement(event.target);
  }, true);

  window.addEventListener("scroll", () => {
    if (enabled && selectedElement) paintOverlay("selected", selectedElement);
    layoutNoteCard();
    if (pins.length > 0) schedulePinLayout();
  }, true);

  window.addEventListener("resize", () => {
    if (enabled && selectedElement) paintOverlay("selected", selectedElement);
    layoutNoteCard();
    if (pins.length > 0) schedulePinLayout();
  });

  // A single-page app changing route by history does not reload the page.
  window.addEventListener("popstate", () => {
    if (pins.length > 0) schedulePinLayout();
  });
  window.addEventListener("hashchange", () => {
    if (pins.length > 0) schedulePinLayout();
  });

  // The page re-renders (HMR, state changes, a route change): pins follow
  // their elements. The overlay's own nodes are not the page: a badge the
  // layout just moved is a mutation too, and answering it scheduled another
  // layout, every frame, for as long as a pin was visible.
  function isOverlayMutation(record) {
    if (isOverlayNode(record.target)) return true;
    if (record.type !== "childList") return false;
    const changed = Array.from(record.addedNodes).concat(Array.from(record.removedNodes));
    return changed.length > 0 && changed.every((node) => isOverlayNode(node));
  }
  try {
    new MutationObserver((records) => {
      if (!enabled || pins.length === 0) return;
      if (records.every(isOverlayMutation)) return;
      schedulePinLayout();
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  } catch {
    // Without an observer the pins still re-lay out on scroll and resize.
  }
${buildCodevalanchePreviewInspectorDiagnosticsScript()}
  installConsoleDiagnostics();
  post({ type: "ready" });
})();`
}

// Only active HTML tags are insertion boundaries. A closing body tag in a
// script string, or a script example in a comment/template, is page content.
function* previewInspectorHtmlTags(html: string) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<![^>]*(?:>|$)|<\?[^>]*(?:>|$)|<\/?([a-z][a-z0-9:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giy
  let templateDepth = 0
  let offset = 0
  while (offset < html.length) {
    const nextTag = html.indexOf("<", offset)
    if (nextTag === -1) return
    tags.lastIndex = nextTag
    const match = tags.exec(html)
    if (!match) {
      // A chunk ending inside a tag must wait for its remainder. Searching
      // past it could mistake text in an unfinished quoted attribute for HTML.
      if (/^<(?:\/?[a-z]|!|\?|$)/i.test(html.slice(nextTag))) return
      offset = nextTag + 1
      continue
    }
    offset = tags.lastIndex
    if (!match[1]) continue
    const name = match[1].toLowerCase()
    const closing = match[0].startsWith("</")
    if (name === "template") {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1))
      continue
    }
    if (templateDepth === 0) yield { name, closing, index: match.index, end: tags.lastIndex, tag: match[0] }
    if (!closing && /^(script|style|title|textarea|xmp|iframe|noembed|noframes|noscript)$/.test(name)) {
      const endTag = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, "gi")
      endTag.lastIndex = tags.lastIndex
      const end = endTag.exec(html)
      if (!end) return
      offset = endTag.lastIndex
    } else if (!closing && name === "plaintext") {
      return
    }
  }
}

/** A safe boundary in a complete document or an incrementally received prefix. */
export function findCodevalanchePreviewInspectorInsertionOffset(html: string, complete = false): number | null {
  for (const token of previewInspectorHtmlTags(html)) {
    if (!token.closing && token.name === "script") return token.index
    if (token.closing && token.name === "head") return token.index
    if (!token.closing && token.name === "body") return token.end
    if (token.closing && (token.name === "body" || token.name === "html")) return token.index
  }
  return complete ? html.length : null
}

export function injectCodevalanchePreviewInspectorOverlay(
  html: string,
  script = buildCodevalanchePreviewInspectorOverlayScript(),
) {
  const marker = new RegExp(`\\s${PREVIEW_INSPECTOR_SCRIPT_MARKER}(?=\\s|=|/?>)`, "i")
  for (const token of previewInspectorHtmlTags(html)) {
    if (token.name === "script" && !token.closing && marker.test(token.tag.replace(/"[^"]*"|'[^']*'/g, ""))) {
      return html
    }
  }

  const safeScript = script.replace(/<\/script/gi, "<\\/script")
  const scriptTag = `<script ${PREVIEW_INSPECTOR_SCRIPT_MARKER}>${safeScript}</script>`
  // Install before page scripts run, while retaining preceding encoding and
  // policy metadata. The overlay creates its decorations only when requested.
  const offset = findCodevalanchePreviewInspectorInsertionOffset(html, true)!
  return `${html.slice(0, offset)}${scriptTag}${html.slice(offset)}`
}
