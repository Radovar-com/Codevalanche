import type { CodevalanchePreviewInspectorElementEvidence as Evidence } from "./workspacePreviewInspectorProtocol.ts"
import { isVisualProofLocalUrl } from "./workspaceVisualProofPolicy.ts"
import { CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT } from "./workspacePreviewAnnotationChips.ts"

type Triple = [number, number, number]
export type AnnotationMeasurements = { viewport: Triple; sizes: (Triple | null)[] }

function triple(value: unknown): value is Triple {
  return Array.isArray(value) && value.length === 3 &&
    value.every(n => typeof n === "number" && n > 0 && n <= 1_000_000)
}

// Native page events are untrusted even after the shell's shape check.
export function readAnnotationMeasurements(frame: Readonly<Record<string, unknown>>, ticket: string, count: number): AnnotationMeasurements | null {
  const {viewport, sizes} = frame
  if (frame.__codevalanchev2PreviewInspector !== true || frame.type !== "annotation_measurements" ||
      frame.ticket !== ticket || Object.keys(frame).length !== 5 || !triple(viewport) ||
      !Array.isArray(sizes) || sizes.length !== count || !count || count > CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT ||
      !sizes.every(size => size === null || triple(size))) return null
  return {viewport, sizes}
}

export function originalMeasurements(evidence: Evidence): {viewport: Triple; size: Triple} | null {
  const view = evidence.viewport, rect = evidence.rect
  const viewport = [view?.width, view?.height, view?.devicePixelRatio]
  const font = evidence.style?.fontSize
  const size = [rect?.width, rect?.height, typeof font === "string" && font.endsWith("px") ? Number(font.slice(0,-2)) : 0]
  return triple(viewport) && triple(size) ? { viewport, size } : null
}

// The overlay prefers unique test IDs and IDs. A structural path, even if it
// still matches exactly once, may now name a different item in a reordered list.
function stableTarget(e: Evidence) {
  if (e.quote || e.box || typeof e.selector !== "string" || e.selector.length > 512 ||
    typeof e.tagName !== "string" || e.tagName.length > 80) return null
  const attribute = e.selector.startsWith("#") ? "id" : e.selector.startsWith('[data-testid="') ? "data-testid" :
    e.selector.startsWith('[data-test-id="') ? "data-test-id" : null
  if (!attribute) return null
  const value = attribute === "id" ? e.id : Array.isArray(e.attributes) && e.attributes.find(a => a?.name === attribute)?.value
  if (!value || typeof value !== "string" || value.length > 120 || value.endsWith("...")) return null
  return { attribute, value, selector: e.selector, tag: e.tagName }
}

export function buildAnnotationMeasurementScript(url: string, evidence: Evidence[], ticket: string) {
  if (!isVisualProofLocalUrl(url) || !evidence.length || evidence.length > CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT) return null
  const address = new URL(url)
  if (evidence.some(e => e.pageRoute !== address.pathname + address.search + address.hash)) return null
  const targets = evidence.map(stableTarget)
  // Rebuild selectors from literal attribute values, never execute a page-supplied selector.
  return `(() => {
    if (location.href !== ${JSON.stringify(address.href)}) return;
    const viewport = [innerWidth, innerHeight, devicePixelRatio];
    const sizes = ${JSON.stringify(targets)}.map(target => {
      if (!target) return null;
      const {attribute, value, selector, tag} = target;
      const escaped = CSS.escape(value);
      const key = attribute === "id" ? "#" + escaped : "[" + attribute + '="' + escaped + '"]';
      if (key !== selector) return null;
      const matches = document.querySelectorAll(key);
      const el = matches[0];
      if (matches.length !== 1 || el.localName !== tag || el.getAttribute(attribute) !== value ||
          el.closest('[hidden],[inert],[aria-hidden="true"]') ||
          !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return null;
      const {width,height} = el.getBoundingClientRect();
      const font = parseFloat(getComputedStyle(el).fontSize);
      return [width,height,font].every(n => n > 0 && n <= 1000000) ? [width,height,font] : null;
    });
    window.__codevalancheInspector?.post({__codevalanchev2PreviewInspector:true,
      type:"annotation_measurements", ticket:${JSON.stringify(ticket)}, viewport, sizes});
  })()`
}
