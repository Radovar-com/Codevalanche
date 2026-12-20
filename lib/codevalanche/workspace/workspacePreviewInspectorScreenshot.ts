/**
 * THE CROP - a part of the preview inspector's overlay script
 * (`buildCodevalanchePreviewInspectorOverlayScript`), spliced into its closure
 * as script text: the page cloned with its computed styles, then drawn with
 * the mark outlined in the accent.
 *
 * Uses from the overlay: `OVERLAY_ATTRIBUTE`, `clampNumber`, `ACCENT`,
 * `ACCENT_RGB`, `RING_RGB`.
 * Defines: `prepareAnnotationScreenshot` (clones at once),
 * `renderAnnotationScreenshot` (draws), and their helpers.
 */
export function buildCodevalanchePreviewInspectorScreenshotScript() {
  return `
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
      const svg = "<svg xmlns=\\"http://www.w3.org/2000/svg\\" width=\\"" + cropWidth + "\\" height=\\"" + cropHeight + "\\" viewBox=\\"0 0 " + cropWidth + " " + cropHeight + "\\"><foreignObject x=\\"0\\" y=\\"0\\" width=\\"" + cropWidth + "\\" height=\\"" + cropHeight + "\\">" + prepared.serialized + "</foreignObject></svg>";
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
`
}
