import defaults from "./codevalanchePageDefaults.json" with { type: "json" }

/**
 * Studio's reading style for HTML fragments without an authored stylesheet.
 * Never edit the saved HTML, attach listeners to it, or put dynamic content
 * into this stylesheet (codevalanchePageDefaults.json, also read by the native page pictures). The frame accepts only plain CSS without angle brackets.
 * Inline styles and styles attached by the page keep normal cascade priority.
 */
const DOCUMENT_STYLE = defaults.style.join("\n")

export function pageDocumentDefaults(source: string): string {
  return /<(?:style|link)\b/iu.test(source) ? "" : DOCUMENT_STYLE
}
