import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/** A published page is handed to one opaque frame and uses the panel's own viewport. */
export const CODEVALANCHE_PAGE_FRAME_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/page-frame")
export const CODEVALANCHE_PAGE_MAX_SOURCE_BYTES = 2 * 1024 * 1024
export const CODEVALANCHE_PAGE_FRAME_CONNECT = "cv-page-connect"
export const CODEVALANCHE_PAGE_FRAME_READY = "cv-page-ready"

export function isCodevalanchePageSource(source: unknown): source is string {
  return typeof source === "string" && source.length <= CODEVALANCHE_PAGE_MAX_SOURCE_BYTES
    && Boolean(source.trim()) && new TextEncoder().encode(source).byteLength <= CODEVALANCHE_PAGE_MAX_SOURCE_BYTES
}

/** Match the fixed native shell byte for byte. Only its authenticated parent's port supplies the document. */
export function buildCodevalanchePageFrameShellDocument(): string {
  return String.raw`<!doctype html>
<!-- Accept one bounded document from Studio. The port only carries presentation. -->
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><script>
(function () {
  var MAX = 2097152;
  function connect(event) {
    if (window.parent === window || event.source !== window.parent || event.data !== "cv-page-connect" || event.ports.length !== 1) return;
    window.removeEventListener("message", connect);
    var port = event.ports[0];
    port.onmessage = function (message) {
      var draw = message.data;
      var source = draw && draw.source;
      if (typeof source !== "string" || source.length > MAX || !source.trim() || new TextEncoder().encode(source).byteLength > MAX) { port.close(); return; }
      var validCss = function (css) { return typeof css === "string" && css.length <= 16384 && !/[<>]/.test(css); };
      if (!validCss(draw.css)) { port.close(); return; }
      var beginCheck = window.__cvPageMeasure;
      var prefix = /^(?:\s|<!--[\s\S]*?-->)*(?:<!doctype\s+html(?:[^>"']|"[^"]*"|'[^']*')*>\s*)?(?:<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>\s*)?(?:<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>|)/i.exec(source)[0];
      var styleId = "cv-page-theme-" + Math.random().toString(36).slice(2);
      document.open();
      var finishCheck = beginCheck && beginCheck(port, source, styleId);
      var commenting = false, hovered = null, marks = [], marking = false, markStyle = null, tabbed = [];
      function collapse(text) { return String(text || "").replace(/\s+/g, " ").trim(); }
      // Studio constructs these patches from the original source. Never serialize the running DOM.
      var originals = new Map(), selected = null, editing = false;
      function preview(changes) {
        var next = new Map();
        changes.forEach(function (patch) {
          var node = document.querySelector(patch.selector);
          if (!node) return;
          var initial = originals.get(node) || { styles: {} };
          Object.keys(patch.styles || {}).forEach(function (key) {
            if (!initial.styles[key]) initial.styles[key] = [node.style.getPropertyValue(key), node.style.getPropertyPriority(key)];
          });
          if (patch.text !== undefined && initial.text === undefined && !node.children.length) initial.text = node.textContent;
          if (patch.value !== undefined && initial.value === undefined && node.matches("input[data-cv-adjust][type=range],input[data-cv-adjust][type=color],input[data-cv-adjust][type=checkbox],input[data-cv-adjust][type=text],select[data-cv-adjust]")) initial.value = node.type === "checkbox" ? String(node.checked) : node.value;
          originals.set(node, initial);
          next.set(node, patch);
        });
        originals.forEach(function (initial, node) {
          var patch = next.get(node) || {};
          Object.keys(initial.styles).forEach(function (key) {
            var value = patch.styles && patch.styles[key], old = initial.styles[key];
            if (value) node.style.setProperty(key, value, "important");
            else if (old[0]) node.style.setProperty(key, old[0], old[1]);
            else node.style.removeProperty(key);
          });
          if (initial.text !== undefined && !node.children.length) node.textContent = patch.text === undefined ? initial.text : patch.text;
          if (initial.value !== undefined) {
            var value = patch.value === undefined ? initial.value : patch.value;
            if ((node.type === "checkbox" ? String(node.checked) : node.value) !== value) {
              if (node.type === "checkbox") node.checked = value === "true";
              else node.value = value;
              node.dispatchEvent(new Event("input", { bubbles: true }));
              node.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
          if (!next.has(node)) originals.delete(node);
        });
        if (marks.length) sendMarks();
      }
      function region(r) {
        if (!commenting || !r || r.width < 5 || r.height < 5) return;
        var center = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        var el = target(center) || rows()[0];
        if (!el) return;
        el = el.closest("[data-cv-anchor]") || el;
        var base = el.getBoundingClientRect();
        var geometry = [r.x, r.y, r.width, r.height, innerWidth, innerHeight, r.x-base.left, r.y-base.top].map(Math.round).join(" ");
        pick(el, "element", null, null, null, {left:r.x,top:r.y,width:r.width,height:r.height}, "<!--cv-region " + geometry + "--><!--cv-size " + Math.round(base.width) + " " + Math.round(base.height) + "--><!--cv-scroll " + Math.round(window.scrollX) + " " + Math.round(window.scrollY) + "--> ");
      }
      function candidate(el) {
        if (!el || el.nodeType !== 1 || /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|HTML|BODY)$/.test(el.tagName)) return false;
        if (el.hasAttribute("data-cv-anchor") || /^(IMG|CANVAS|VIDEO|INPUT|HR|svg)$/.test(el.tagName)) return true;
        if (editing && /^(DIV|SECTION|MAIN|ARTICLE|HEADER|FOOTER|ASIDE|NAV|UL|OL|TABLE|TR|FIGURE|BUTTON|FORM)$/.test(el.tagName)) return true;
        for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return true;
        return false;
      }
      function rows() {
        var all = document.body ? document.body.getElementsByTagName("*") : [], found = [];
        for (var i = 0; i < all.length && found.length < 4000; i++) if (candidate(all[i])) found.push(all[i]);
        return found;
      }
      function target(node) {
        var el = node && (node.nodeType === 1 ? node : node.parentElement);
        while (el && !candidate(el)) el = el.parentElement;
        return el;
      }
      function selectorOf(el) {
        var parts = [];
        for (var node = el; node && node !== document.body && parts.length < 12; node = node.parentElement) {
          var n = 1;
          for (var sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.tagName === node.tagName) n++;
          parts.unshift(node.tagName.toLowerCase() + ":nth-of-type(" + n + ")");
        }
        return ["body"].concat(parts).join(" > ").slice(0, 512);
      }
      function anchorOf(el) { var a = el.closest("[data-cv-anchor]"); return a ? a.getAttribute("data-cv-anchor").slice(0, 120) : null; }
      function box(r) { return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; }
      // The page's own markup, without the marks comment mode adds (hover, Tab stops).
      function markup(el) {
        var copy = el.cloneNode(true), added = [copy].concat(Array.prototype.slice.call(copy.querySelectorAll("[data-cv-comment-hover],[data-cv-comment-tab],[data-cv-comment-flash]")));
        added.forEach(function (node) {
          if (node.hasAttribute("data-cv-comment-tab")) node.removeAttribute("tabindex");
          ["data-cv-comment-hover", "data-cv-comment-tab", "data-cv-comment-flash"].forEach(function (name) { node.removeAttribute(name); });
        });
        return copy.outerHTML;
      }
      function pick(el, kind, quote, prefix, suffix, rect, note, inline) {
        var paint;
        if (editing) {
          if (selected) selected.removeAttribute("data-cv-edit-target");
          selected = el;
          var style = getComputedStyle(el);
          paint = [style.color,style.backgroundColor,style.fontSize,style.paddingTop,style.fontWeight];
        }
        var packet = { type: inline ? "cv-page-inline" : "cv-page-pick", kind: kind, tag: el.tagName.toLowerCase().slice(0, 24), anchorId: anchorOf(el), selector: selectorOf(el),
          quote: quote, prefix: prefix, suffix: suffix, elementText: collapse(el.textContent).slice(0, 120), html: ((note || "") + markup(el)).slice(0, 2000), rect: box(rect || el.getBoundingClientRect()), box: box(el.getBoundingClientRect()) };
        if (paint) { packet.paint = paint; selected.setAttribute("data-cv-edit-target",""); }
        if (!editing) hover(null);
        port.postMessage(packet);
      }
      function hover(el) {
        if (hovered) hovered.removeAttribute("data-cv-comment-hover");
        hovered = el;
        if (el) el.setAttribute("data-cv-comment-hover", "");
      }
      function pinAt(base, x, y) {
        function ratio(distance, extent) { return Math.round(10000 * Math.max(0, Math.min(1, distance / Math.max(1, extent)))); }
        return "<!--cv-pin " + ratio(x - base.left, base.width) + " " + ratio(y - base.top, base.height) + "--> ";
      }
      function sendMarks() {
        if (marking) return;
        marking = true;
        requestAnimationFrame(function () {
          marking = false;
          port.postMessage({ type: "cv-page-marks", items: marks.map(function (m) { return { id: m.id, rect: box(m.el.getBoundingClientRect()) }; }) });
        });
      }
      function comment(on) {
        commenting = on;
        if (!markStyle) {
          markStyle = document.createElement("style");
          markStyle.textContent = "[data-cv-edit-target]{outline:2px solid Highlight!important;outline-offset:3px!important}[data-cv-comment-hover],[data-cv-comment-tab]:focus{outline:2px solid Highlight!important;outline-offset:2px!important}[data-cv-comment-flash]{outline:3px solid Highlight!important;outline-offset:3px!important}";
          document.head.appendChild(markStyle);
        }
        if (!on) hover(null);
        document.documentElement.style.cursor = on ? "crosshair" : "";
        // Keyboard: in comment mode each part of the page is a Tab stop, and Enter picks it.
        tabbed.forEach(function (el) { el.removeAttribute("tabindex"); el.removeAttribute("data-cv-comment-tab"); });
        tabbed = on ? rows().filter(function (el) { return !el.hasAttribute("tabindex"); }) : [];
        tabbed.forEach(function (el) { el.setAttribute("tabindex", "0"); el.setAttribute("data-cv-comment-tab", ""); });
      }
      window.addEventListener("dblclick", function(event) {
        if (!event.isTrusted || !editing) return;
        var el = target(event.target);
        if (!el) return;
        event.preventDefault();
        event.stopPropagation();
        pick(el,"element",null,null,null,null,null,true);
      },true);
      window.addEventListener("mousemove", function (event) { if (commenting && event.isTrusted) hover(target(event.target)); }, true);
      window.addEventListener("click", function (event) {
        if (!commenting) return;
        event.preventDefault();
        event.stopPropagation();
        var selection = window.getSelection();
        if (!event.isTrusted || selection && !selection.isCollapsed) return;
        var el = target(event.target);
        if (!el) return;
        if (editing || !event.detail) { pick(el, "element", null, null, null); return; }
        // Persist a position relative to the same anchor the thread will follow after reflow.
        var base = (el.closest("[data-cv-anchor]") || el).getBoundingClientRect();
        pick(el, "element", null, null, null, { left: event.clientX, top: event.clientY, width: 0, height: 0 }, pinAt(base, event.clientX, event.clientY));
      }, true);
      window.addEventListener("mouseup", function (event) {
        var selection = window.getSelection();
        if (!commenting || !event.isTrusted || !selection || selection.isCollapsed || !selection.rangeCount) return;
        var range = selection.getRangeAt(0), el = target(range.commonAncestorContainer);
        if (!el) return;
        var before = document.createRange(), after = document.createRange();
        before.setStart(el, 0); before.setEnd(range.startContainer, range.startOffset);
        after.setStart(range.endContainer, range.endOffset); after.setEnd(el, el.childNodes.length);
        pick(el, "selection", collapse(selection.toString()).slice(0, 300), collapse(before.toString()).slice(-40) || null,
          collapse(after.toString()).slice(0, 40) || null, range.getBoundingClientRect(),
          pinAt(el.getBoundingClientRect(), range.getBoundingClientRect().right, range.getBoundingClientRect().top));
      }, true);
      window.addEventListener("keydown", function (event) {
        if (event.isTrusted && event.key === "Escape") { port.postMessage({ type: "cv-page-comment-exit" }); return; }
        if (!commenting) return;
        if ((event.key === "Enter" || event.key === " ") && event.target instanceof Element) {
          var el = target(event.target);
          if (!el) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.isTrusted) pick(el, "element", null, null, null);
        }
      }, true);
      window.addEventListener("resize", function () { if (marks.length) sendMarks(); });
      window.addEventListener("scroll", function (event) { if (event.target !== document && marks.length) sendMarks(); }, { capture: true, passive: true });
      window.addEventListener("mouseleave", function () { if (hovered) hover(null); });
      var observer = typeof ResizeObserver === "function" ? new ResizeObserver(function () { if (marks.length) sendMarks(); }) : null;
      function link(event) {
        if (commenting) return;
        var el = event.target instanceof Element ? event.target.closest("a[href],area[href]") : null;
        if (!el || (event.type === "auxclick" && event.button !== 1)) return;
        event.preventDefault();
        if (!event.isTrusted) return;
        var href = el.getAttribute("href");
        if (href && href[0] === "#") {
          try { document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView(); } catch (_) {}
        } else if (href && href.length <= 2048) { port.postMessage({ type: "cv-page-link", href: href }); }
      }
      window.addEventListener("wheel", function (event) {
        if (event.isTrusted && event.ctrlKey && !event.defaultPrevented) port.postMessage({ type: "cv-page-wheel-zoom", delta: event.wheelDeltaY });
      }, { passive: true });
      window.addEventListener("click", link, true);
      window.addEventListener("auxclick", link, true);
      // Measure only the opted-in grid. Gestures and history belong to the enclosing Studio page.
      var board = null, measuring = false, boardObserver = null;
      function measureBoard() {
        if (!board || measuring) return;
        measuring = true;
        requestAnimationFrame(function () {
          measuring = false;
          if (!board) return;
          var style = getComputedStyle(board);
          var narrow = innerWidth < 480 || style.display !== "grid" || style.gridAutoRows !== "28px" ||
            style.columnGap !== "12px" || style.rowGap !== "12px" || style.gridTemplateColumns.split(" ").length !== 12;
          port.postMessage({ type: "cv-page-board", rect: box(board.getBoundingClientRect()), narrow: narrow });
        });
      }
      window.addEventListener("scroll", measureBoard, {capture:true, passive:true});
      window.addEventListener("resize", measureBoard);
      // Reject oversized text before cloning/PNG work. Copy only visible export nodes
      // in small batches, and keep the live canvas and its placeholder paired.
      var exporting = false;
      async function exportBody() {
        var limit = 8388608, remaining = limit, count = 0, pictures = [], encoder = new TextEncoder();
        var body = document.body, node = body, parent = document.createDocumentFragment(), start = performance.now();
        if (!body) return "";
        while (node) {
          if (++count > 100000) return "";
          if (count % 128 === 0 && performance.now() - start > 6) {
            await new Promise(function (done) { setTimeout(done, 0); });
            start = performance.now();
            if (!body.contains(node)) return "";
          }
          var copy = null;
          if (node.nodeType === 3) {
            if (node.length > remaining) return "";
            remaining -= encoder.encode(node.data).length;
            if (remaining < 0) return "";
            copy = node.cloneNode(false);
          } else if (node.nodeType === 1 && !node.matches("script,style,noscript,template,[hidden]")) {
            if (node.localName === "canvas") {
              if (pictures.length < 60) {
                copy = document.createElement("img");
                copy.setAttribute("data-cv-figure", "");
                pictures.push([node, copy]);
                parent.appendChild(copy);
              }
            } else {
              for (var attr of node.attributes) {
                remaining -= attr.name.length + attr.value.length + 4;
                if (remaining < 0) return "";
              }
              copy = node.cloneNode(false);
            }
          }
          if (copy && node.localName !== "canvas") {
            parent.appendChild(copy);
            if (node.firstChild) { parent = copy; node = node.firstChild; continue; }
          }
          while (node !== body && !node.nextSibling) { node = node.parentNode; parent = parent.parentNode; }
          if (node === body) break;
          node = node.nextSibling;
        }
        var root = parent.firstChild;
        if (!root) return "";
        var html = root.outerHTML;
        if (html.length > limit) return "";
        remaining = limit - encoder.encode(html).length;
        if (remaining < 0) return "";
        if (!pictures.length) return html;
        for (var pair of pictures) {
          var canvas = pair[0], image = pair[1];
          if (canvas.width * canvas.height > 16000000) return "";
          try {
            var blob = await new Promise(function (done) { canvas.toBlob(done, "image/png"); });
            if (!blob) continue;
            // Base64 grows in groups of four. Reserve the data URL prefix and src attribute too.
            remaining -= 4 * Math.ceil(blob.size / 3) + 29;
            if (remaining < 0) return "";
            var url = await new Promise(function (done, fail) {
              var reader = new FileReader();
              reader.onload = function () { done(reader.result); };
              reader.onerror = reader.onabort = fail;
              reader.readAsDataURL(blob);
            });
            image.setAttribute("src", url);
          } catch (e) { image.alt = ""; }
        }
        html = root.outerHTML;
        return html.length <= limit && encoder.encode(html).length <= limit ? html : "";
      }
      port.onmessage = function (update) {
        var value = update.data;
        if (!value) return;
        if (value.type === "cv-page-board") {
          if (boardObserver) boardObserver.disconnect();
          board = value.selector ? document.querySelector(value.selector) : null;
          if (board && board.hasAttribute("data-cv-board")) {
            if (typeof ResizeObserver === "function") {
              boardObserver = new ResizeObserver(measureBoard);
              boardObserver.observe(board);
              boardObserver.observe(document.documentElement);
            }
            measureBoard();
          } else board = null;
          return;
        }
        if (value.type === "cv-page-pan" && board && Number.isFinite(value.dy)) {
          window.scrollBy(0, Math.max(-640, Math.min(640, value.dy)));
          return;
        }
        if (value.type === "cv-page-preview" && Array.isArray(value.changes)) { preview(value.changes); return; }
        if (value.type === "cv-page-region") { region(value.rect); return; }
        if (value.type === "cv-page-edit") {
          editing = value.on === true;
          if (selected) { selected.removeAttribute("data-cv-edit-target"); selected = null; }
          if (commenting) comment(true);
          return;
        }
        if (value.type === "cv-page-comment" && typeof value.on === "boolean") { comment(value.on); return; }
        if (value.type === "cv-page-export") {
          if (exporting) return;
          exporting = true;
          exportBody().catch(function () { return ""; }).then(function (html) {
            exporting = false;
            port.postMessage({ type: "cv-page-export", html: html });
          });
          return;
        }
        if (value.type === "cv-page-snapshot") {
          var budget = 1500000;
          port.postMessage({ type: "cv-page-snapshot", elements: rows().map(function (el) {
            var text = collapse(el.textContent).slice(0, Math.max(0, Math.min(20000, budget)));
            budget -= text.length;
            return { anchorId: anchorOf(el), ownAnchor: el.hasAttribute("data-cv-anchor"), selector: selectorOf(el), text: text };
          }) });
          return;
        }
        if (value.type === "cv-page-selection") {
          port.postMessage({ type: "cv-page-selection", text: String(window.getSelection() || "").trim().slice(0, 1000) });
          return;
        }
        if (value.type === "cv-page-locate" && Array.isArray(value.items)) {
          var found = rows();
          marks = value.items.slice(0, 500).filter(function (m) { return m && typeof m.id === "string" && found[m.element]; })
            .map(function (m) { return { id: m.id.slice(0, 80), el: found[m.element] }; });
          if (observer) observer.disconnect();
          if (observer && marks.length) {
            observer.observe(document.documentElement);
            marks.forEach(function (m) { observer.observe(m.el); });
          }
          if (typeof value.flash === "number" && found[value.flash]) {
            var flashed = found[value.flash];
            flashed.scrollIntoView({ block: "center" });
            flashed.setAttribute("data-cv-comment-flash", "");
            setTimeout(function () { flashed.removeAttribute("data-cv-comment-flash"); }, 1200);
          }
          sendMarks();
          return;
        }
        if (value.type !== "cv-page-theme" || !validCss(value.css)) return;
        var style = document.getElementById(styleId);
        if (style) style.textContent = value.css;
      };
      document.write(prefix + '<style id="' + styleId + '">' + draw.css + '</style>' + source.slice(prefix.length));
      document.close();
      if (finishCheck) { finishCheck(); return; }
      var position = draw.scroll;
      if (position && Number.isFinite(position.y)) {
        var previous = position.anchor && document.querySelector("[data-cv-anchor=" + CSS.escape(position.anchor) + "]");
        window.scrollTo(0, previous && Number.isFinite(position.offset)
          ? previous.getBoundingClientRect().top + window.scrollY - position.offset : position.y);
      }
      var tracking = false;
      window.addEventListener("scroll", function () {
        if (tracking) return;
        tracking = true;
        requestAnimationFrame(function () {
          tracking = false;
          var nearest = null, distance = Infinity;
          for (var x of [window.innerWidth / 2, window.innerWidth / 4, 1]) {
            var el = document.elementFromPoint(x, 1);
            var anchor = el && el.closest("[data-cv-anchor]");
            if (anchor && Math.abs(anchor.getBoundingClientRect().top) < distance) {
              nearest = anchor; distance = Math.abs(anchor.getBoundingClientRect().top);
            }
          }
          if (marks.length) sendMarks();
          port.postMessage({type:"cv-page-position", anchor:nearest ? nearest.getAttribute("data-cv-anchor").slice(0,120) : null,
            offset:nearest ? nearest.getBoundingClientRect().top : 0, y:Math.max(0,window.scrollY)});
        });
      }, {passive:true});
      port.postMessage("cv-page-drawn");
    };
    port.postMessage("cv-page-ready");
  }
  window.addEventListener("message", connect);
})();
</script></body></html>
`
}
