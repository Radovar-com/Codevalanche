/** DOM helpers for the picked element's unique selector, visible text and font label. */
export function buildCodevalanchePreviewInspectorElementDescriptionScript() {
  return `  function sanitizeText(value, maxLength) {
    if (!value) return null;
    const compact = String(value).replace(/\\s+/g, " ").trim();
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
      const byTestId = "[" + testIdAttribute + "=\\"" + CSS.escape(element.getAttribute(testIdAttribute) || "") + "\\"]";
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
`
}
