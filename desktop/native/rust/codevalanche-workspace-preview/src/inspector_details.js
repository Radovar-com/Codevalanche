  function sanitizeText(value, maxLength) {
    if (!value) return null;
    const compact = String(value).replace(/\s+/g, " ").trim();
    if (!compact) return null;
    return compact.length > maxLength ? compact.slice(0, maxLength - 3) + "..." : compact;
  }

  function selectsOnly(selector, element) {
    try {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === element;
    } catch {
      return false;
    }
  }

  // The shortest selector that matches the picked element and nothing else
  // (querySelectorAll().length === 1). A test id or an id is used only when it
  // is unique; otherwise the path grows one level at a time - anchored on an
  // ancestor's unique id when there is one - until it names one element, up
  // to the root if it must. A path cut at five levels matched every twin in a
  // list, and the badge jumped to the first of them.
  function buildSelector(element) {
    if (!(element instanceof Element)) return "unknown";
    const testIdAttribute = element.hasAttribute("data-testid") ? "data-testid" : element.hasAttribute("data-test-id") ? "data-test-id" : null;
    if (testIdAttribute) {
      const byTestId = "[" + testIdAttribute + "=\"" + CSS.escape(element.getAttribute(testIdAttribute) || "") + "\"]";
      if (selectsOnly(byTestId, element)) return byTestId;
    }
    if (element.id) {
      const byId = "#" + CSS.escape(element.id);
      if (selectsOnly(byId, element)) return byId;
    }

    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      const tag = CSS.escape(current.localName);
      const parent = current.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter((sibling) => sibling.localName === current.localName);
      parts.unshift(siblings.length <= 1 ? tag : tag + ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")");
      const path = parts.join(" > ");
      if (selectsOnly(path, element)) return path;
      if (parent.id && parent !== document.documentElement && parent !== document.body) {
        const anchored = "#" + CSS.escape(parent.id) + " > " + path;
        if (selectsOnly(anchored, element)) return anchored;
      }
      current = parent;
    }
    return parts.join(" > ") || CSS.escape(element.localName);
  }

  function formatFontValue(style) {
    if (!style) return null;
    const parts = [style.fontSize, style.fontFamily].filter(Boolean);
    return parts.length ? parts.join(" ") : null;
  }

  // Frames and component names that belong to a framework or a bundler, never to the page's author.
  const SOURCE_FRAME_IGNORE = /node_modules|\/@vite\/|@react-refresh|\/react-dom[./-]|\/react[./-](?:development|production)|jsx-dev-runtime|jsx-runtime|\/scheduler[./]|\/next\/dist\/|\/_next\/static\/chunks\/(?:framework|main|webpack|polyfills|react-refresh)|\/\.vite\/deps\/|chunk-[A-Z0-9]{6,}\.js|<anonymous>|^native$/i;
  const INTERNAL_COMPONENT = /^(?:Anonymous|_c\d*|InnerLayoutRouter|OuterLayoutRouter|LayoutRouter|RenderFromTemplateContext|ScrollAndFocusHandler|InnerScrollAndFocusHandler|RedirectBoundary|RedirectErrorBoundary|NotFoundBoundary|NotFoundErrorBoundary|HTTPAccessFallbackBoundary|HTTPAccessFallbackErrorBoundary|ErrorBoundary|ErrorBoundaryHandler|LoadingBoundary|DevRootHTTPAccessFallbackBoundary|HotReload|ReactDevOverlay|Router|AppRouter|ServerRoot|Root|ClientPageRoot|ClientSegmentRoot|AppDevOverlay|AppDevOverlayErrorBoundary|ReplaySsrOnlyErrors|SegmentViewNode|SegmentStateProvider|SegmentBoundaryTriggerNode|Suspense|StrictMode|Fragment|Provider|Consumer|Context|ForwardRef|Memo|Head|MetadataBoundary|ViewportBoundary|OutletBoundary|MetadataWrapper|AsyncMetadataOutlet|__next_[a-z_]+)$/;
  const SOURCE_MAP_MAX_CHARS = 25000000;
  const SOURCE_FETCH_TIMEOUT_MS = 2500;
  const sourceMapCache = new Map();

  function readReactFiber(element) {
    try {
      const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"));
      return key ? element[key] : null;
    } catch {
      return null;
    }
  }

  function readFiberName(fiber) {
    const type = fiber && fiber.type;
    if (!type || typeof type === "string") return null;
    const name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)) || (type.type && (type.type.displayName || type.type.name)) || null;
    return name && !INTERNAL_COMPONENT.test(name) ? name : null;
  }

  // The components the element sits in, nearest first: what the browser's own
  // inspector shows as its component tree, without the framework's wrappers.
  function readComponentStack(element) {
    const names = [];
    let fiber = readReactFiber(element);
    for (let depth = 0; fiber && depth < 80 && names.length < 5; depth += 1, fiber = fiber.return) {
      const name = readFiberName(fiber);
      if (name && names[names.length - 1] !== name) names.push(sanitizeText(name, 60));
    }
    if (names.length === 0) {
      let instance = element.__vueParentComponent || null;
      for (let depth = 0; instance && depth < 20 && names.length < 5; depth += 1, instance = instance.parent) {
        const type = instance.type || {};
        const name = type.name || type.__name || (type.__file ? String(type.__file).split(/[\\/]/).pop().replace(/\.vue$/, "") : null);
        if (name) names.push(sanitizeText(name, 60));
      }
    }
    return names.length ? names : null;
  }

  // The simple props of the nearest component: what a person would read in the
  // browser's own inspector (text, numbers, switches), never functions, objects
  // or children. A few, each short.
  const presentationProps = new Set(["label","size","variant","color","tone","shape","disabled","loading","selected","active","expanded","orientation","align","justify","direction","gap","spacing"]);
  function readComponentProps(element) {
    let fiber = readReactFiber(element);
    for (let depth = 0; fiber && depth < 80; depth += 1, fiber = fiber.return) {
      if (!readFiberName(fiber)) continue;
      const props = fiber.memoizedProps;
      if (!props || typeof props !== "object") return null;
      const out = [];
      for (const name of Object.keys(props)) {
        if (!presentationProps.has(name)) continue;
        const value = Object.getOwnPropertyDescriptor(props, name)?.value;
        const kind = typeof value;
        if (kind !== "string" && kind !== "number" && kind !== "boolean") continue;
        out.push({ name: sanitizeText(name, 40), value: sanitizeText(String(value), 60) || "" });
        if (out.length >= 6) break;
      }
      return out.length ? out : null;
    }
    return null;
  }

  function positiveInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  }

  function cleanSourcePath(value) {
    if (typeof value !== "string") return null;
    let path = value.trim();
    if (!path) return null;
    path = path.replace(/^webpack-internal:\/\/\/(?:\([^)]*\)\/)?/, "")
      .replace(/^webpack:\/\/[^/]*\//, "")
      .replace(/^turbopack:\/\/\/(?:\[project\]\/)?/, "")
      .replace(/^\[project\]\//, "")
      .replace(/^file:\/\/\/?/, "/")
      .replace(/^\/@fs\//, "/")
      .replace(/[?#].*$/, "");
    try { path = decodeURIComponent(path); } catch { /* kept as written */ }
    path = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/([A-Za-z]:\/)/, "$1");
    if (!path || /node_modules|^\(webpack\)|^webpack\/|^\.\.\/\.\.\/node_modules/.test(path)) return null;
    return sanitizeText(path, 400);
  }

  // What the page keeps without asking anyone: React 16-18, Svelte, Vue.
  function readSourceLocation(element) {
    try {
      let fiber = readReactFiber(element);
      for (let depth = 0; fiber && depth < 6; depth += 1, fiber = fiber.return) {
        const source = fiber._debugSource;
        if (source && source.fileName) {
          const file = cleanSourcePath(source.fileName);
          if (file) return { file, line: positiveInteger(source.lineNumber), column: positiveInteger(source.columnNumber) };
        }
        // Only the element's own fiber and the few host fibers right above it:
        // a component far up was not where this element was written.
        if (typeof fiber.type !== "string" && depth > 0) break;
      }
      for (let node = element, depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
        const meta = node.__svelte_meta;
        const loc = meta && meta.loc;
        if (loc && loc.file) {
          const file = cleanSourcePath(loc.file);
          // Svelte 4 counts lines from 0 (its loc also has "char"); Svelte 5 from 1.
          const zeroBased = Object.prototype.hasOwnProperty.call(loc, "char");
          const line = Number.isInteger(loc.line) ? loc.line + (zeroBased ? 1 : 0) : null;
          const column = Number.isInteger(loc.column) ? loc.column + 1 : null;
          if (file) return { file, line: positiveInteger(line), column: positiveInteger(column) };
        }
      }
      const vue = element.__vueParentComponent;
      const vueFile = vue && vue.type && vue.type.__file;
      if (vueFile) {
        const file = cleanSourcePath(vueFile);
        if (file) return { file, line: null, column: null };
      }
    } catch {
      // A page that guards its own objects keeps its secrets.
    }
    return null;
  }

  // React 19: where jsx() was called for this element, as the browser saw it.
  function readStackFrame(element) {
    try {
      let fiber = readReactFiber(element);
      for (let depth = 0; fiber && depth < 6; depth += 1, fiber = fiber.return) {
        const stack = fiber._debugStack && (typeof fiber._debugStack === "string" ? fiber._debugStack : fiber._debugStack.stack);
        if (typeof stack === "string") {
          for (const raw of stack.split("\n").slice(1, 40)) {
            const match = /(?:\(|@|\s)((?:https?|webpack-internal|webpack|file|turbopack):\/\/?[^\s()]+?|\/[^\s()]+?):(\d+):(\d+)\)?\s*$/.exec(raw);
            if (!match || SOURCE_FRAME_IGNORE.test(match[1])) continue;
            return { url: match[1], line: Number(match[2]), column: Number(match[3]) };
          }
        }
        if (typeof fiber.type !== "string" && depth > 0) break;
      }
    } catch {
      // Nothing to read.
    }
    return null;
  }

  const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function decodeVlqSegment(text) {
    const values = [];
    let value = 0;
    let shift = 0;
    for (let index = 0; index < text.length; index += 1) {
      const digit = BASE64_DIGITS.indexOf(text[index]);
      if (digit < 0) return null;
      value += (digit & 31) << shift;
      if (digit & 32) {
        shift += 5;
        continue;
      }
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
    return values;
  }

  // The original place of one generated position (1-based line, 1-based column) in a version 3 map.
  function lookUpSourceMap(map, line, column) {
    if (!map || typeof map !== "object") return null;
    if (Array.isArray(map.sections)) {
      let chosen = null;
      for (const section of map.sections) {
        const offset = section && section.offset;
        if (!offset) continue;
        if (offset.line + 1 < line || (offset.line + 1 === line && offset.column + 1 <= column)) chosen = section;
        else break;
      }
      if (!chosen || !chosen.map) return null;
      const lineInSection = line - chosen.offset.line;
      const columnInSection = lineInSection === 1 ? column - chosen.offset.column : column;
      return lookUpSourceMap(chosen.map, lineInSection, columnInSection);
    }
    if (typeof map.mappings !== "string" || !Array.isArray(map.sources)) return null;
    const lines = map.mappings.split(";");
    if (line < 1 || line > lines.length) return null;
    let sourceIndex = 0;
    let originalLine = 0;
    let originalColumn = 0;
    let best = null;
    for (let lineIndex = 0; lineIndex < line; lineIndex += 1) {
      let generatedColumn = 0;
      const segments = lines[lineIndex] ? lines[lineIndex].split(",") : [];
      for (const segmentText of segments) {
        if (!segmentText) continue;
        const segment = decodeVlqSegment(segmentText);
        if (!segment || segment.length === 0) return null;
        generatedColumn += segment[0];
        if (segment.length >= 4) {
          sourceIndex += segment[1];
          originalLine += segment[2];
          originalColumn += segment[3];
          if (lineIndex === line - 1 && generatedColumn <= column - 1) {
            best = { sourceIndex, line: originalLine + 1, column: originalColumn + 1 };
          }
        }
      }
    }
    if (!best) return null;
    const source = map.sources[best.sourceIndex];
    if (typeof source !== "string") return null;
    const root = typeof map.sourceRoot === "string" && map.sourceRoot && !/^(?:[a-z]+:|\/)/i.test(source) ? map.sourceRoot.replace(/\/?$/, "/") : "";
    return { source: root + source, line: best.line, column: best.column };
  }

  function fetchText(url) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = window.setTimeout(() => { if (controller) controller.abort(); }, SOURCE_FETCH_TIMEOUT_MS);
    return fetch(url, { credentials: "same-origin", signal: controller ? controller.signal : undefined })
      .then((response) => response.ok ? response.text() : null)
      .then((text) => text && text.length <= SOURCE_MAP_MAX_CHARS ? text : null)
      .catch(() => null)
      .finally(() => window.clearTimeout(timer));
  }

  function decodeBase64Utf8(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder().decode(bytes);
  }

  // The source map of one served module: inline, or the file its last
  // sourceMappingURL names. Only from the page's own origin: an annotation
  // fetches nothing from anywhere else.
  function loadSourceMap(moduleUrl) {
    if (sourceMapCache.has(moduleUrl)) return sourceMapCache.get(moduleUrl);
    const loading = (async () => {
      let url;
      try { url = new URL(moduleUrl, window.location.href); } catch { return null; }
      if (url.origin !== window.location.origin) return null;
      const code = await fetchText(url.href);
      if (!code) return null;
      const matches = code.match(/[#@]\s*sourceMappingURL=([^\s'"]+)/g);
      if (!matches) return null;
      const reference = matches[matches.length - 1].replace(/^[#@]\s*sourceMappingURL=/, "");
      let text = null;
      const inline = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(reference);
      if (inline) {
        try { text = decodeBase64Utf8(inline[1]); } catch { return null; }
      } else {
        let mapUrl;
        try { mapUrl = new URL(reference, url.href); } catch { return null; }
        if (mapUrl.origin !== window.location.origin) return null;
        text = await fetchText(mapUrl.href);
      }
      if (!text) return null;
      try { return JSON.parse(text); } catch { return null; }
    })();
    sourceMapCache.set(moduleUrl, loading);
    if (sourceMapCache.size > 40) sourceMapCache.delete(sourceMapCache.keys().next().value);
    return loading;
  }

  // React 19's place, turned from the served module back into the file the
  // author wrote. A served path that already is the file (a dev server serving
  // /src/App.tsx) is kept when the module has no map.
  async function resolveSourceLocationAsync(element) {
    const frame = readStackFrame(element);
    if (!frame) return null;
    if (/^webpack-internal:/.test(frame.url)) {
      const file = cleanSourcePath(frame.url);
      return file ? { file, line: positiveInteger(frame.line), column: positiveInteger(frame.column) } : null;
    }
    const map = await loadSourceMap(frame.url);
    const original = map ? lookUpSourceMap(map, frame.line, frame.column) : null;
    if (original) {
      const file = cleanSourcePath(original.source);
      return file ? { file, line: positiveInteger(original.line), column: positiveInteger(original.column) } : null;
    }
    let pathname = null;
    try { pathname = new URL(frame.url, window.location.href).pathname; } catch { return null; }
    if (!/\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i.test(pathname)) return null;
    const file = cleanSourcePath(pathname);
    return file ? { file, line: null, column: null } : null;
  }

  const NOTE_INK = "#F2F7F7";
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

  const UNKNOWN_COLOR = "#000000";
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
