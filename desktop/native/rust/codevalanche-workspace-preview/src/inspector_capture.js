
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
    const legacy = /^(?:rgba?|hsla?)\(([^)]*)\)$/.exec(text);
    if (legacy) {
      const parts = legacy[1].split(/[\s,/]+/).filter(Boolean);
      return parts.length >= 4 && parseFloat(parts[3]) <= 0;
    }
    const alpha = /\/\s*([0-9.]+)%?\s*\)$/.exec(text);
    return Boolean(alpha) && parseFloat(alpha[1]) <= 0;
  }

  function readFilterOpacity(filter) {
    if (!filter || filter === "none") return 1;
    let factor = 1;
    const pattern = /opacity\(\s*([0-9.]+)(%?)\s*\)/g;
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
      if (/^rect\(0(?:px)?,? 0(?:px)?,? 0(?:px)?,? 0(?:px)?\)$/.test(style.clip)) return false;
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

  // Pin and pick colours (lib/ui/painted-colors.ts): they paint inside the page.
  const PIN_WORKING = "#F59E0B", PIN_WORKING_INK = "#1F1300", PIN_DONE = "#16A34A", READY_EDGE = "#288985";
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


  const SCREENSHOT_RENDER_TIMEOUT_MS = 1500;
  // A crop travels as one frame; the native relay drops frames over 4 MB, so
  // a crop is bounded in pixels and, if still too heavy, re-encoded.
  const SCREENSHOT_MAX_SIDE_PX = 2000;
  const SCREENSHOT_MAX_DATA_URL_CHARS = 3000000;

  function copyComputedStyle(source, target) {
    if (!(source instanceof Element) || !(target instanceof Element)) return;
    const computed = window.getComputedStyle(source);
    let cssText = "";
    for (let index = 0; index < computed.length; index += 1) {
      const propertyName = computed[index];
      cssText += propertyName + ":" + computed.getPropertyValue(propertyName) + ";";
    }
    target.setAttribute("style", cssText);
  }

  // A clone keeps no scroll position: the content of a box scrolled inside the
  // page (a phone screen, a list) is moved by as much, so the crop shows the
  // part that was on screen and not the box's top.
  function carryScrollOffset(source, clone) {
    if (!(source instanceof Element) || !(clone instanceof Element)) return;
    if (source === document.scrollingElement || source === document.documentElement || source === document.body) return;
    const left = source.scrollLeft;
    const top = source.scrollTop;
    if (!left && !top) return;
    for (const child of Array.from(clone.children)) {
      if (!child.style) continue;
      const current = child.style.transform;
      child.style.transform = "translate(" + (-left) + "px, " + (-top) + "px)" + (current && current !== "none" ? " " + current : "");
    }
  }

  // The page as it lays out now, shifted so that the crop's top-left corner
  // (in viewport coordinates, possibly outside the visible viewport) is the
  // origin: a pin scrolled out of view still gets a crop of its element.
  function clonePageForScreenshot(originLeft, originTop) {
    const sourceRoot = document.body || document.documentElement;
    const cloneRoot = sourceRoot.cloneNode(true);
    const sourceNodes = [sourceRoot].concat(Array.from(sourceRoot.querySelectorAll("*")));
    const cloneNodes = [cloneRoot].concat(Array.from(cloneRoot.querySelectorAll("*")));
    for (let index = 0; index < sourceNodes.length; index += 1) {
      copyComputedStyle(sourceNodes[index], cloneNodes[index]);
    }
    for (let index = 0; index < sourceNodes.length; index += 1) {
      carryScrollOffset(sourceNodes[index], cloneNodes[index]);
    }
    cloneRoot.querySelectorAll("script,[" + OVERLAY_ATTRIBUTE + "]").forEach((node) => node.remove());
    const wrapper = document.createElement("div");
    wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
    wrapper.style.position = "relative";
    // Keep the body's collapsing first margin inside the translated viewport.
    // Otherwise it moves fixed descendants but not the canvas outline.
    wrapper.style.display = "flow-root";
    wrapper.style.width = Math.max(document.documentElement.scrollWidth, window.innerWidth) + "px";
    wrapper.style.minHeight = Math.max(document.documentElement.scrollHeight, window.innerHeight) + "px";
    wrapper.style.background = window.getComputedStyle(document.body || document.documentElement).backgroundColor || "#ffffff";
    wrapper.style.transform = "translate(" + (-(window.scrollX + originLeft)) + "px," + (-(window.scrollY + originTop)) + "px)";
    wrapper.appendChild(cloneRoot);
    return wrapper;
  }

  function loadDataUrlImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      const timeout = window.setTimeout(() => {
        image.onload = null;
        image.onerror = null;
        reject(new Error("Annotation screenshot rendering timed out."));
      }, SCREENSHOT_RENDER_TIMEOUT_MS);
      image.onload = () => {
        window.clearTimeout(timeout);
        resolve(image);
      };
      image.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error("Could not render annotation screenshot."));
      };
      image.src = dataUrl;
    });
  }

  // One mark's crop - a picked element, or the box drawn on it - outlined in
  // the accent. In two steps: the page is cloned at once (the crop is this
  // moment, whatever the page does while it is drawn), then drawn. No number
  // is burned in: a chip's number is its place in the composer, which changes
  // when another chip is removed.
  function prepareAnnotationScreenshot(mark) {
    try {
      if (!mark) return null;
      const viewportWidth = Math.max(1, window.innerWidth);
      const viewportHeight = Math.max(1, window.innerHeight);
      const documentWidth = Math.max(document.documentElement.scrollWidth, viewportWidth);
      const documentHeight = Math.max(document.documentElement.scrollHeight, viewportHeight);
      const rect = mark;
      const targetCenterX = rect.left + rect.width / 2;
      const targetCenterY = rect.top + rect.height / 2;
      const paddedWidth = rect.width + clampNumber(Math.max(192, rect.width * 1.5), 192, 420);
      const paddedHeight = rect.height + clampNumber(Math.max(260, rect.height * 4), 260, 620);
      const minimumCropWidth = Math.min(viewportWidth, Math.max(320, viewportWidth * 0.66));
      const minimumCropHeight = Math.min(viewportHeight, Math.max(340, viewportHeight * 0.45));
      const cropWidth = Math.max(1, Math.min(viewportWidth, Math.max(paddedWidth, minimumCropWidth)));
      const cropHeight = Math.max(1, Math.min(viewportHeight, Math.max(paddedHeight, minimumCropHeight)));
      // Kept inside the document, not inside the visible viewport: the element
      // may have been scrolled away since it was picked.
      const minimumLeft = -window.scrollX;
      const minimumTop = -window.scrollY;
      const cropLeft = clampNumber(targetCenterX - cropWidth / 2, minimumLeft, Math.max(minimumLeft, documentWidth - window.scrollX - cropWidth));
      const cropTop = clampNumber(targetCenterY - cropHeight / 2, minimumTop, Math.max(minimumTop, documentHeight - window.scrollY - cropHeight));
      return {
        serialized: new XMLSerializer().serializeToString(clonePageForScreenshot(cropLeft, cropTop)),
        cropWidth,
        cropHeight,
        mark: { left: rect.left - cropLeft, top: rect.top - cropTop, width: rect.width, height: rect.height },
      };
    } catch {
      return null;
    }
  }

  async function renderAnnotationScreenshot(prepared) {
    try {
      if (!prepared) return null;
      const cropWidth = prepared.cropWidth;
      const cropHeight = prepared.cropHeight;
      const mark = prepared.mark;
      const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + cropWidth + "\" height=\"" + cropHeight + "\" viewBox=\"0 0 " + cropWidth + " " + cropHeight + "\"><foreignObject x=\"0\" y=\"0\" width=\"" + cropWidth + "\" height=\"" + cropHeight + "\">" + prepared.serialized + "</foreignObject></svg>";
      const image = await loadDataUrlImage("data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg));
      const dpr = Math.min(
        clampNumber(window.devicePixelRatio || 1, 1.5, 2),
        SCREENSHOT_MAX_SIDE_PX / Math.max(cropWidth, cropHeight),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(cropWidth * dpr));
      canvas.height = Math.max(1, Math.round(cropHeight * dpr));
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.scale(dpr, dpr);
      context.drawImage(image, 0, 0, cropWidth, cropHeight);
      context.fillStyle = "rgba(" + ACCENT_RGB + ", 0.16)";
      context.fillRect(mark.left, mark.top, mark.width, mark.height);
      // The dark ring is laid down first and the accent stroke covers its
      // middle, so one accent reads on a light and on a dark page alike.
      context.strokeStyle = "rgba(" + RING_RGB + ", 0.85)";
      context.lineWidth = 4;
      context.strokeRect(mark.left, mark.top, mark.width, mark.height);
      context.strokeStyle = ACCENT;
      context.lineWidth = 2;
      context.strokeRect(mark.left, mark.top, mark.width, mark.height);
      const png = canvas.toDataURL("image/png");
      if (png.length <= SCREENSHOT_MAX_DATA_URL_CHARS) return png;
      const jpeg = canvas.toDataURL("image/jpeg", 0.85);
      return jpeg.length <= SCREENSHOT_MAX_DATA_URL_CHARS ? jpeg : null;
    } catch {
      return null;
    }
  }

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
