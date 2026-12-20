/* Measure rendered content inside the opaque page. Only bounded, advisory observations cross its private port. */
window.__cvPageMeasure = ((capture) => function (port, source, themeStyleId) {
  const errors = [], blocked = [];
  const unique = (array, value, limit) => {
    if (array.length < limit && value && !array.includes(value)) array.push(value);
  };
  const error = (e) => unique(errors, String(e.message || "Script error").slice(0, 200), 5);
  window.addEventListener("error", error);
  window.addEventListener("unhandledrejection", e => error({ message: e.reason?.message || String(e.reason) }));
  document.addEventListener("securitypolicyviolation", e => unique(blocked, String(e.blockedURI).slice(0, 500), 10));
  const selector = el => {
    if (!el) return null;
    const anchor = el.closest("[data-cv-anchor]");
    return (anchor ? '[data-cv-anchor="' + CSS.escape(anchor.dataset.cvAnchor) + '"]'
      : el.id ? "#" + CSS.escape(el.id) : el.localName + (el.classList[0] ? "." + CSS.escape(el.classList[0]) : "")).slice(0, 200);
  };
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = color => {
    // Computed sRGB colors already contain the actual channels. Canvas readback in
    // an opaque Chromium frame may be privacy-protected and altered per document.
    const channels = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(color);
    if (channels) return [Number(channels[1])/255, Number(channels[2])/255, Number(channels[3])/255, Number(channels[4] ?? 1)];
    ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data).map(n => n / 255);
  };
  const cache = new Map();
  const parsed = c => { if (!cache.has(c)) cache.set(c, rgba(c)); return cache.get(c); };
  function blend(top, bottom) {
    const a = top[3] + bottom[3] * (1 - top[3]);
    return a === 0 ? [0,0,0,0] : [0,1,2].map(i =>
      (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat(a);
  }
  function luminance(rgb) {
    return rgb.slice(0,3).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
      .reduce((v, n, i) => v + n * [.2126,.7152,.0722][i], 0);
  }
  function contrast(el, canvasBackground) {
    let bg = [0,0,0,0], fg = parsed(getComputedStyle(el).color);
    for (let p = el; p; p = p.parentElement) {
      const style = getComputedStyle(p);
      if (style.backgroundImage !== "none" && (bg[3] < 1 || fg[3] < 1)) return null;
      const color = parsed(style.backgroundColor);
      bg = blend(bg, color); fg = blend(fg, color);
      bg[3] *= Number(style.opacity); fg[3] *= Number(style.opacity);
    }
    const l1 = luminance(blend(fg,canvasBackground)), l2 = luminance(blend(bg,canvasBackground));
    return (Math.max(l1,l2) + .05) / (Math.min(l1,l2) + .05);
  }
  return function finish() {
    async function measure() {
      if (capture) {
        window.scrollTo({ left: Number(capture[1]), top: Number(capture[2]), behavior: "instant" });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        port.postMessage({ type: "cv-page-measured" });
        return;
      }
      const body = document.body || document.documentElement;
      const root = document.documentElement;
      const width = root.clientWidth;
      const horizontal = root.scrollWidth > width + 1;
      const low = [];
      const systemPaint=document.createElement("span");
      systemPaint.style.setProperty("background-color","Canvas","important");
      systemPaint.hidden=true; body.appendChild(systemPaint);
      const canvasBackground=parsed(getComputedStyle(systemPaint).backgroundColor);
      systemPaint.remove();
      let widest = null, right = width;
      for (const el of document.querySelectorAll("body,body *")) {
        if (!el.getClientRects().length) continue;
        const rect = el.getBoundingClientRect();
        if (horizontal && rect.right > right) { right = rect.right; widest = el; }
        if (low.length === 5 || !Array.from(el.childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim())) continue;
        if (getComputedStyle(el).visibility !== "visible") continue;
        const ratio = contrast(el,canvasBackground);
        if (ratio !== null && ratio < 4.5) low.push({ selector: selector(el), ratio: Math.round(ratio * 100) / 100 });
      }
      let colors = 0, usesVariables = false;
      const literal = /#[\da-f]{3,4}\b|#[\da-f]{6}(?:[\da-f]{2})?\b|(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)a?\([^)]*\)/gi;
      const inspect = txt => {
        const clean = txt.replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\([^)]*\)/gi, "");
        usesVariables ||= /var\(\s*--page-[\w-]+/.test(clean);
        for (const m of clean.matchAll(literal)) if (!m[0].includes("var(")) colors++;
        for (const m of clean.matchAll(/(?:^|[;:{,\s])([a-z]+)(?=$|[;}\s,!])/gi)) {
          const word=m[1].toLowerCase();
          if (word !== "transparent" && !/^(?:inherit|initial|unset|revert|currentcolor|canvas|canvastext|linktext|buttonface|buttontext|field|fieldtext|highlight|highlighttext|accentcolor|accentcolortext)$/.test(word) && CSS.supports("color",word)) colors++;
        }
      };
      for (const sheet of document.styleSheets) {
        if (sheet.ownerNode?.id === themeStyleId) continue;
        try {
          const visit = rules => { for (const rule of rules) { if (rule.style) inspect(rule.style.cssText); if (rule.cssRules) visit(rule.cssRules); } };
          visit(sheet.cssRules);
        } catch (_) { /* external rules are unavailable to this origin */ }
      }
      for (const el of document.querySelectorAll("[style],svg [fill],svg [stroke],svg [stop-color],svg[fill],svg[stroke]")) {
        for (const attr of ["style","fill","stroke","stop-color"]) if (el.hasAttribute(attr)) inspect(el.getAttribute(attr));
      }
      const title = document.title.trim();
      const visibleText = body.innerText.trim();
      port.postMessage({ type:"cv-page-measured", title:{present:!!title, words:title ? title.split(/\s+/u).length : 0},
        scriptErrors:errors, blockedRequests:blocked, overflowAt390:{horizontal, widestSelector:selector(widest)},
        hardcodedColors:colors, usesPageVariables:usesVariables, anchors:document.querySelectorAll("[data-cv-anchor]").length,
        emptyBody:!visibleText && !Array.from(body.querySelectorAll("img,svg,canvas,video,audio,input,button,table,textarea,select")).some(el=>el.getClientRects().length),
        lowContrast:low });
    }
    const settled = new Promise(resolve => {
      if (document.readyState === "complete") resolve();
      else window.addEventListener("load", resolve, { once:true });
    });
    settled.then(() => document.fonts.ready).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).then(measure);
  };
})(/^#capture,(\d+),(\d+)$/.exec(location.hash));
