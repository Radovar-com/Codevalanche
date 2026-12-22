import { PAINTED_COLORS } from "../../ui/painted-colors.ts"
import { buildCodevalanchePreviewInspectorScreenshotScript } from "./workspacePreviewInspectorScreenshot.ts"
import { buildCodevalanchePreviewInspectorVisibilityScript } from "./workspacePreviewInspectorVisibility.ts"

/** Page-side only. Keep the pick, its frozen crop and its marker in the same
 * overlay closure on both transports. No node or page state is cached by Studio. */
export function buildCodevalanchePreviewInspectorCaptureScript() {
  return `${buildCodevalanchePreviewInspectorVisibilityScript()}
  // Pin and pick colours (lib/ui/painted-colors.ts): they paint inside the page.
  const PIN_WORKING = ${JSON.stringify(PAINTED_COLORS.inspectorPinWorking)}, PIN_WORKING_INK = ${JSON.stringify(PAINTED_COLORS.inspectorPinWorkingInk)}, PIN_DONE = ${JSON.stringify(PAINTED_COLORS.inspectorPinDone)}, READY_EDGE = ${JSON.stringify(PAINTED_COLORS.inspectorReadyEdge)};
  // The box being drawn: the accent, a dark ring, and nothing that takes the pointer.
  function paintBox(box) {
    if (!boxOverlay) {
      const node = document.createElement("div");
      node.setAttribute(OVERLAY_ATTRIBUTE, "box");
      node.setAttribute("aria-hidden", "true");
      node.style.position = "fixed";
      node.style.pointerEvents = "none";
      node.style.zIndex = "2147483647";
      node.style.boxSizing = "border-box";
      node.style.border = "2px solid " + ACCENT;
      node.style.borderRadius = "4px";
      node.style.background = "rgba(" + ACCENT_RGB + ", 0.12)";
      node.style.boxShadow = "0 0 0 1px rgba(" + RING_RGB + ", 0.55)";
      document.documentElement.appendChild(node);
      boxOverlay = node;
    }
    boxOverlay.style.display = "block";
    boxOverlay.style.left = box.left + "px";
    boxOverlay.style.top = box.top + "px";
    boxOverlay.style.width = box.width + "px";
    boxOverlay.style.height = box.height + "px";
  }

  function hideBox() {
    if (boxOverlay) boxOverlay.style.display = "none";
  }

  // H-A4: the oldest picks go first, except the ones a numbered chip still
  // names. Clicks the host refuses (duplicates, over the chip limit) are
  // picks too; they must not push out a live chip's element, which would
  // move its number to whatever its selector names now. Bounded: at most
  // PICK_MEMORY unpinned picks plus the host's pins.
  function trimPicks() {
    if (picks.size <= PICK_MEMORY) return;
    const pinned = new Set();
    for (const marker of pins) if (typeof marker.pickId === "string") pinned.add(marker.pickId);
    for (const id of Array.from(picks.keys())) {
      if (picks.size <= PICK_MEMORY) break;
      if (!pinned.has(id)) picks.delete(id);
    }
  }

  // A pick, remembered: its element, where the box sat on it, and - when the
  // host will ask for a crop - the page cloned at that moment.
  function rememberPick(element, box) {
    pickSequence += 1;
    const pickId = "pick-" + Date.now().toString(36) + "-" + pickSequence;
    const rect = element.getBoundingClientRect();
    const pick = {
      element,
      box: box ? { left: box.left - rect.left, top: box.top - rect.top, width: box.width, height: box.height } : null,
      crop: null,
    };
    picks.set(pickId, pick);
    trimPicks();
    // Once this task is over (the press's own pressed look gone), before the
    // page can change: whatever it does next, the crop is this moment.
    if (screenshotsOnPick) window.setTimeout(() => freezePickCrop(pick), 0);
    return pickId;
  }

  // Where a pick's mark is now: its box, carried along with its element, or the element.
  function readPickMark(pick) {
    const rect = pick.element.getBoundingClientRect();
    return pick.box
      ? { left: rect.left + pick.box.left, top: rect.top + pick.box.top, width: pick.box.width, height: pick.box.height }
      : { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  function freezePickCrop(pick) {
    if (pick.crop) return pick.crop;
    if (!pick.element.isConnected) return Promise.resolve(null);
    const crop = renderAnnotationScreenshot(prepareAnnotationScreenshot(readPickMark(pick)));
    pick.crop = crop;
    // A crop nobody asked for does not stay in the page.
    window.setTimeout(() => {
      if (pick.crop === crop) pick.crop = null;
    }, FROZEN_CROP_TTL_MS);
    return crop;
  }

  // One match or none: a selector that matches twice is not a place to draw
  // a pin (the first twin in a list is not the element that was picked).
  function resolvePinElement(selector) {
    try {
      const matches = Array.from(document.querySelectorAll(selector)).filter((element) => !isOverlayNode(element));
      return matches.length === 1 ? matches[0] : null;
    } catch {
      return null;
    }
  }

  // The route a pin was picked on is the only route it is drawn on, so a
  // single-page app that changes route without a reload does not show another
  // page's pins. The hash is not part of it: an in-page anchor is the same page.
  function isOnCurrentRoute(route) {
    if (typeof route !== "string" || !route) return true;
    const hash = route.indexOf("#");
    const withoutHash = hash === -1 ? route : route.slice(0, hash);
    return withoutHash === window.location.pathname + window.location.search;
  }

  // A marker is a picture of the chip's number, not a control: the chip in
  // the composer is what a person acts on (and what a screen reader reads), so
  // the marker is hidden from assistive technology and lets clicks through.
  function ensurePinBadge(marker) {
    const existing = pinBadges.get(marker.id);
    if (existing) return existing;
    const node = document.createElement("div");
    node.setAttribute("data-codevalanchev2-preview-inspector-overlay", "pin-badge");
    node.setAttribute("data-pin-id", marker.id);
    node.setAttribute("aria-hidden", "true");
    ensureOverlayStyle();
    node.style.position = "fixed";
    node.style.zIndex = "2147483646";
    node.style.pointerEvents = "none";
    node.style.display = "none";
    node.style.minWidth = "22px";
    node.style.height = "22px";
    node.style.padding = "0 6px";
    node.style.boxSizing = "border-box";
    node.style.borderRadius = "9999px";
    node.style.font = "600 12px/22px system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    node.style.fontVariantNumeric = "tabular-nums";
    node.style.textAlign = "center";
    node.style.background = ACCENT;
    node.style.color = ACCENT_INK;
    document.documentElement.appendChild(node);
    pinBadges.set(marker.id, node);
    return node;
  }

  // Annotation wave 2: the number's color says where its request is - the
  // accent while it waits in the composer, amber while the agent works on it,
  // green once that turn has finished. Nothing else on the page changes.
  const PIN_STATE_COLORS = { working: [PIN_WORKING, PIN_WORKING_INK], done: [PIN_DONE, ACCENT_INK] };
  function paintPinState(badge, state) {
    const key = state === "working" || state === "done" ? state : "ready";
    if (badge.getAttribute("data-pin-state") === key) return;
    badge.setAttribute("data-pin-state", key);
    const colors = PIN_STATE_COLORS[key] || [ACCENT, ACCENT_INK];
    badge.style.background = colors[0];
    badge.style.color = colors[1];
    // One thin teal edge separates the bright accent from a white page.
    // Keep the sent states' light edge and the same soft shadow.
    const edge = key === "ready" ? READY_EDGE : "rgba(255, 255, 255, 0.95)";
    badge.style.boxShadow = "0 0 0 1.5px " + edge + ", 0 1px 3px rgba(" + RING_RGB + ", 0.3), 0 2px 8px rgba(" + RING_RGB + ", 0.18)";
  }

  function layoutPins() {
    const live = new Set();
    for (const marker of pins) {
      live.add(marker.id);
      const badge = ensurePinBadge(marker);
      paintPinState(badge, marker.state);
      // The picked element itself while it is in the page, with its box on
      // it: a selector is a position in the page, and a page that renders
      // something before it (a sheet it opens) moves that position.
      const pick = typeof marker.pickId === "string" ? picks.get(marker.pickId) : null;
      let rect = null;
      let target = null;
      if (enabled && isOnCurrentRoute(marker.route)) {
        if (pick && pick.element.isConnected) {
          target = pick.element;
          rect = readPickMark(pick);
        } else {
          target = resolvePinElement(marker.selector);
          rect = target ? target.getBoundingClientRect() : null;
        }
      }
      if (!rect || !isRectInViewport(rect) || isRectClippedAway(target, rect)) {
        if (pinBadgeSignatures.get(badge) !== "hidden") {
          badge.style.display = "none";
          pinBadgeSignatures.set(badge, "hidden");
        }
        continue;
      }
      const left = Math.max(0, Math.round(rect.left - 14));
      const top = Math.max(0, Math.round(rect.top - 14));
      const signature = [marker.number, left, top].join("|");
      if (pinBadgeSignatures.get(badge) === signature) continue;
      pinBadgeSignatures.set(badge, signature);
      badge.textContent = String(marker.number);
      badge.style.display = "block";
      badge.style.left = left + "px";
      badge.style.top = top + "px";
    }
    for (const [id, badge] of pinBadges) {
      if (live.has(id)) continue;
      badge.remove();
      pinBadges.delete(id);
    }
  }

  function schedulePinLayout() {
    if (pinLayoutScheduled) return;
    pinLayoutScheduled = true;
    window.requestAnimationFrame(() => {
      pinLayoutScheduled = false;
      layoutPins();
    });
  }

${buildCodevalanchePreviewInspectorScreenshotScript()}
  function clampNumber(value, min, max) {
    return Math.max(min, Math.min(value, max));
  }

  async function capturePin(target) {
    if (!isOnCurrentRoute(target.route)) return null;
    if (target.pickId != null) {
      // A stale pick must never fall back to another document's matching selector.
      const pick = picks.get(target.pickId);
      if (!pick || (!pick.crop && !pick.element.isConnected)) return null;
      const dataUrl = await freezePickCrop(pick);
      pick.crop = null;
      return dataUrl;
    }
    const element = resolvePinElement(target.selector);
    return element ? renderAnnotationScreenshot(prepareAnnotationScreenshot(element.getBoundingClientRect())) : null;
  }

  // The crops the host asked for: one frame per element (a crop too heavy for
  // the relay loses only itself), then one closing frame so the host stops
  // waiting at once. An element not on this route, or not exactly once on the
  // page, answers with no image rather than someone else's. A target that
  // names its pick is that pick: the page as it was cloned at the pick, or
  // the picked element itself, never what its selector names now.
  async function captureRequestedPins(requestId, requested) {
    for (const target of requested.slice(0, CAPTURE_MAX_PINS)) {
      if (!target || typeof target.id !== "string" || typeof target.selector !== "string") continue;
      const dataUrl = await capturePin(target);
      post({ type: "pin_screenshot", requestId, pinId: target.id, dataUrl });
    }
    post({ type: "pin_screenshots_done", requestId });
  }
`
}
