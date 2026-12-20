import { CODEVALANCHE_ANNOTATION_PRESENTATION_PROPS } from "./workspacePreviewInspectorProtocol.ts"

/**
 * WHERE THE PICKED ELEMENT IS WRITTEN - a part of the preview inspector's
 * overlay script (`buildCodevalanchePreviewInspectorOverlayScript`), spliced
 * into its closure as script text.
 *
 * Annotation, wave 1 (Maintainer, 17 Dec 2026: "the agent gets the exact file and
 * line"). Before this the overlay knew a source file only from a
 * `data-codevalanche-source` mark almost no page carries, and the host guessed
 * `app/page.tsx` from the route. A page in development already knows where
 * each element was written; this reads it, in the order a framework keeps it:
 *
 * 1. React 16-18 (`jsxDEV`): the element's fiber `_debugSource` - file, line, column.
 * 2. Svelte (dev): `__svelte_meta.loc` on the element.
 * 3. Vue (dev): the component's `type.__file` (a file, no line).
 * 4. React 19 (dev): the fiber's `_debugStack`, the stack of the `jsx()` call
 *    that made the element. Its first frame outside the framework is the line
 *    in the served module; the module's own source map (inline, or the file
 *    it names) turns that into the original file and line. This part is
 *    asynchronous and arrives after the pick as an `element_source` frame.
 *
 * Plus, for React, the names of the components the element sits in (nearest
 * first, the framework's own left out) and the nearest component's simple
 * props. Nothing here is guessed: a page that keeps none of this (a
 * production build, an external site) answers nothing and the host names no
 * file. The host checks every path against the workspace before an agent
 * reads it.
 *
 * Uses from the overlay: `sanitizeText`. Defines: `readReactFiber`,
 * `readSourceLocation`, `readComponentStack`, `readComponentProps`,
 * `resolveSourceLocationAsync`, and the source-map reader they need.
 */
export function buildCodevalanchePreviewInspectorSourceScript() {
  return String.raw`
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
  const presentationProps = new Set(${JSON.stringify(CODEVALANCHE_ANNOTATION_PRESENTATION_PROPS)});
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
`
}
