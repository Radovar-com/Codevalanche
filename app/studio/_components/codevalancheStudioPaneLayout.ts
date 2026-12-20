/**
 * THE PANE LAYOUT ENGINE (owner decision, 14 Oct 2026: panes as in Claude's
 * desktop app).
 *
 * The region between the conversation and the right-hand control bar holds a
 * split tree of rounded panes, one pane per kind (Files, Changes, Browser,
 * Terminal, Side chat, and the kinds added later). Everything here is pure and
 * free of React and the DOM, so every rule is unit-tested directly:
 *
 *  - the first pane opens the region at `regionStartRatio` of the content area;
 *  - each further pane SPLITS THE LARGEST open pane by area: side by side when
 *    that pane is wider than tall, stacked otherwise;
 *  - closing a pane collapses its parent split into the sibling;
 *  - a split never shrinks a side below the pane minimum, and opening a pane
 *    that would do so first closes the least recently focused pane;
 *  - a pane can be maximized over the whole content area and restored.
 *
 * Geometry is AFFINE: every edge is `ratio × region size + px`, so the view can
 * render it as `calc(…% + …px)` without measuring anything, and the minimum
 * checks resolve the same forms against a measured size.
 */

type CodevalanchePaneAxis = "row" | "column"

export type CodevalanchePaneNode<K extends string = string> =
  | { readonly type: "pane"; readonly kind: K }
  | {
    readonly type: "split"
    /** `row`: the two sides sit side by side; `column`: they are stacked. */
    readonly axis: CodevalanchePaneAxis
    /** Share of the split's length (minus the gap) the first side takes. */
    readonly ratio: number
    readonly first: CodevalanchePaneNode<K>
    readonly second: CodevalanchePaneNode<K>
  }

export type CodevalanchePaneLayout<K extends string = string> = {
  readonly root: CodevalanchePaneNode<K> | null
  /** Share of the content area's width the pane region takes while docked. */
  readonly regionRatio: number
  /** Open kinds, least recently focused first. */
  readonly focusOrder: readonly K[]
  readonly maximized: K | null
  /** The tab each pane shows, as an id its own content understands. */
  readonly activeTabs: Readonly<Partial<Record<K, string>>>
}

export type CodevalanchePaneSize = { readonly width: number; readonly height: number }

export const CODEVALANCHE_PANE_LAYOUT_LIMITS = Object.freeze({
  /** The first pane opens the region at this share of the content area. */
  regionStartRatio: 0.45,
  regionMinWidth: 320,
  conversationMinWidth: 480,
  paneMinWidth: 280,
  paneMinHeight: 180,
  /** Between two panes, and between the conversation and the region. */
  gap: 8,
  /** The conversation, the divider, and one pane at its compact minimum. */
  narrowContentWidth: 768,
  /** How far a narrow window's drawer stays from the conversation's start edge. */
  overlayStartMargin: 48,
})

const CODEVALANCHE_PANE_LAYOUT_EMPTY: CodevalanchePaneLayout<never> = Object.freeze({
  root: null,
  regionRatio: CODEVALANCHE_PANE_LAYOUT_LIMITS.regionStartRatio,
  focusOrder: Object.freeze([]) as readonly never[],
  maximized: null,
  activeTabs: Object.freeze({}),
})

export function createEmptyCodevalanchePaneLayout<K extends string>(): CodevalanchePaneLayout<K> {
  return CODEVALANCHE_PANE_LAYOUT_EMPTY as CodevalanchePaneLayout<K>
}

/* ------------------------------------------------------------------ *
 * Tree reading
 * ------------------------------------------------------------------ */

export function listCodevalanchePaneKinds<K extends string>(root: CodevalanchePaneNode<K> | null): K[] {
  if (!root) return []
  if (root.type === "pane") return [root.kind]
  return [...listCodevalanchePaneKinds(root.first), ...listCodevalanchePaneKinds(root.second)]
}

export function isCodevalanchePaneOpen<K extends string>(layout: CodevalanchePaneLayout<K>, kind: K): boolean {
  return listCodevalanchePaneKinds(layout.root).includes(kind)
}

/** A split is addressed by the path of choices from the root: "" is the root, "0" its first side, "01"… */
export type CodevalanchePaneSplitPath = string

function nodeAt<K extends string>(root: CodevalanchePaneNode<K> | null, path: CodevalanchePaneSplitPath): CodevalanchePaneNode<K> | null {
  let node = root
  for (const step of path) {
    if (!node || node.type !== "split") return null
    node = step === "0" ? node.first : node.second
  }
  return node
}

function replaceAt<K extends string>(
  root: CodevalanchePaneNode<K>,
  path: CodevalanchePaneSplitPath,
  replace: (node: CodevalanchePaneNode<K>) => CodevalanchePaneNode<K>,
): CodevalanchePaneNode<K> {
  if (path.length === 0) return replace(root)
  if (root.type !== "split") return root
  return path[0] === "0"
    ? { ...root, first: replaceAt(root.first, path.slice(1), replace) }
    : { ...root, second: replaceAt(root.second, path.slice(1), replace) }
}

function pathOfPane<K extends string>(root: CodevalanchePaneNode<K> | null, kind: K, path = ""): CodevalanchePaneSplitPath | null {
  if (!root) return null
  if (root.type === "pane") return root.kind === kind ? path : null
  return pathOfPane(root.first, kind, `${path}0`) ?? pathOfPane(root.second, kind, `${path}1`)
}

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

/** `ratio × size + px` along one dimension of the region. */
export type CodevalanchePaneAffine = { readonly ratio: number; readonly px: number }

export type CodevalanchePaneFrame = {
  readonly x: CodevalanchePaneAffine
  readonly y: CodevalanchePaneAffine
  readonly width: CodevalanchePaneAffine
  readonly height: CodevalanchePaneAffine
}

export type CodevalanchePaneDividerFrame = CodevalanchePaneFrame & {
  readonly path: CodevalanchePaneSplitPath
  readonly axis: CodevalanchePaneAxis
  /** The frame of the split the divider belongs to: a drag reads its ratio against it. */
  readonly split: CodevalanchePaneFrame
}

const affine = (ratio: number, px: number): CodevalanchePaneAffine => ({ ratio, px })
const add = (left: CodevalanchePaneAffine, right: CodevalanchePaneAffine): CodevalanchePaneAffine => affine(left.ratio + right.ratio, left.px + right.px)
const scale = (value: CodevalanchePaneAffine, factor: number): CodevalanchePaneAffine => affine(value.ratio * factor, value.px * factor)
const shift = (value: CodevalanchePaneAffine, px: number): CodevalanchePaneAffine => affine(value.ratio, value.px + px)

function resolveCodevalanchePaneAffine(value: CodevalanchePaneAffine, size: number): number {
  return value.ratio * size + value.px
}

/** `calc(…)` for an affine edge, relative to the containing region. */
export function formatCodevalanchePaneAffine(value: CodevalanchePaneAffine): string {
  const percent = Math.round(value.ratio * 1_000_000) / 10_000
  const px = Math.round(value.px * 100) / 100
  if (px === 0) return `${percent}%`
  return `calc(${percent}% ${px < 0 ? "-" : "+"} ${Math.abs(px)}px)`
}

const FULL_FRAME: CodevalanchePaneFrame = { x: affine(0, 0), y: affine(0, 0), width: affine(1, 0), height: affine(1, 0) }

/**
 * Each open pane's frame and each split's divider, relative to the region.
 * The gap between two sides is `gap` pixels; the divider fills that gap.
 */
export function computeCodevalanchePaneFrames<K extends string>(
  root: CodevalanchePaneNode<K> | null,
  gap: number = CODEVALANCHE_PANE_LAYOUT_LIMITS.gap,
): { panes: Map<K, CodevalanchePaneFrame>; dividers: CodevalanchePaneDividerFrame[] } {
  const panes = new Map<K, CodevalanchePaneFrame>()
  const dividers: CodevalanchePaneDividerFrame[] = []
  const visit = (node: CodevalanchePaneNode<K>, frame: CodevalanchePaneFrame, path: string) => {
    if (node.type === "pane") {
      panes.set(node.kind, frame)
      return
    }
    if (node.axis === "row") {
      const firstWidth = scale(shift(frame.width, -gap), node.ratio)
      const secondWidth = scale(shift(frame.width, -gap), 1 - node.ratio)
      const dividerX = add(frame.x, firstWidth)
      visit(node.first, { ...frame, width: firstWidth }, `${path}0`)
      visit(node.second, { ...frame, x: shift(dividerX, gap), width: secondWidth }, `${path}1`)
      dividers.push({ path, axis: "row", x: dividerX, y: frame.y, width: affine(0, gap), height: frame.height, split: frame })
      return
    }
    const firstHeight = scale(shift(frame.height, -gap), node.ratio)
    const secondHeight = scale(shift(frame.height, -gap), 1 - node.ratio)
    const dividerY = add(frame.y, firstHeight)
    visit(node.first, { ...frame, height: firstHeight }, `${path}0`)
    visit(node.second, { ...frame, y: shift(dividerY, gap), height: secondHeight }, `${path}1`)
    dividers.push({ path, axis: "column", x: frame.x, y: dividerY, width: frame.width, height: affine(0, gap), split: frame })
  }
  if (root) visit(root, FULL_FRAME, "")
  return { panes, dividers }
}

export type CodevalanchePaneRect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export function resolveCodevalanchePaneFrame(frame: CodevalanchePaneFrame, size: CodevalanchePaneSize): CodevalanchePaneRect {
  return {
    x: resolveCodevalanchePaneAffine(frame.x, size.width),
    y: resolveCodevalanchePaneAffine(frame.y, size.height),
    width: resolveCodevalanchePaneAffine(frame.width, size.width),
    height: resolveCodevalanchePaneAffine(frame.height, size.height),
  }
}

/** The smallest region a subtree fits in without a side below the pane minimum. */
function measureCodevalanchePaneMinimum<K extends string>(
  node: CodevalanchePaneNode<K> | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): CodevalanchePaneSize {
  if (!node) return { width: 0, height: 0 }
  if (node.type === "pane") return { width: limits.paneMinWidth, height: limits.paneMinHeight }
  const first = measureCodevalanchePaneMinimum(node.first, limits)
  const second = measureCodevalanchePaneMinimum(node.second, limits)
  return node.axis === "row"
    ? { width: first.width + limits.gap + second.width, height: Math.max(first.height, second.height) }
    : { width: Math.max(first.width, second.width), height: first.height + limits.gap + second.height }
}

/** True when every open pane is at least the pane minimum in a region of `size`. */
export function fitsCodevalanchePaneMinimums<K extends string>(
  root: CodevalanchePaneNode<K> | null,
  size: CodevalanchePaneSize,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): boolean {
  const { panes } = computeCodevalanchePaneFrames(root, limits.gap)
  const epsilon = 0.5
  for (const frame of panes.values()) {
    const rect = resolveCodevalanchePaneFrame(frame, size)
    if (rect.width + epsilon < limits.paneMinWidth || rect.height + epsilon < limits.paneMinHeight) return false
  }
  return true
}

/* ------------------------------------------------------------------ *
 * Transitions
 * ------------------------------------------------------------------ */

function withFocus<K extends string>(focusOrder: readonly K[], kind: K): K[] {
  return [...focusOrder.filter((entry) => entry !== kind), kind]
}

/** The open pane with the largest area in a region of `size` (the first one on a tie). */
function largestPane<K extends string>(root: CodevalanchePaneNode<K>, size: CodevalanchePaneSize, gap: number) {
  const { panes } = computeCodevalanchePaneFrames(root, gap)
  let best: { kind: K; rect: CodevalanchePaneRect } | null = null
  for (const [kind, frame] of panes) {
    const rect = resolveCodevalanchePaneFrame(frame, size)
    if (!best || rect.width * rect.height > best.rect.width * best.rect.height + 0.5) best = { kind, rect }
  }
  return best
}

/** The region's size when nothing was measured yet: a tall desktop region. */
const CODEVALANCHE_PANE_FALLBACK_REGION: CodevalanchePaneSize = Object.freeze({ width: 640, height: 800 })

/**
 * Opens `kind` (or focuses it when it is already open).
 *
 * The new pane splits the largest open pane by area: side by side when that
 * pane is wider than tall, stacked otherwise, the new pane after (right of or
 * below) the one it split. When the result would leave a pane below the
 * minimum in a region of `region`, the least recently focused pane is closed
 * first and the split is tried again.
 */
export function openCodevalanchePane<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  kind: K,
  region: CodevalanchePaneSize | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): CodevalanchePaneLayout<K> {
  if (isCodevalanchePaneOpen(layout, kind)) {
    const focused = focusCodevalanchePane(layout, kind)
    return focused.maximized !== null && focused.maximized !== kind
      ? { ...focused, maximized: null }
      : focused
  }
  const size = region && region.width > 0 && region.height > 0 ? region : CODEVALANCHE_PANE_FALLBACK_REGION
  let current: CodevalanchePaneLayout<K> = { ...layout, maximized: null }
  for (;;) {
    if (!current.root) {
      return { ...current, root: { type: "pane", kind }, focusOrder: withFocus(current.focusOrder, kind) }
    }
    const target = largestPane(current.root, size, limits.gap)!
    const axis: CodevalanchePaneAxis = target.rect.width > target.rect.height ? "row" : "column"
    const path = pathOfPane(current.root, target.kind)!
    const root = replaceAt(current.root, path, (node) => ({ type: "split", axis, ratio: 0.5, first: node, second: { type: "pane", kind } }))
    if (fitsCodevalanchePaneMinimums(root, size, limits)) {
      return { ...current, root, focusOrder: withFocus(current.focusOrder, kind) }
    }
    const leastRecent = current.focusOrder.find((entry) => entry !== kind && isCodevalanchePaneOpen(current, entry))
      ?? listCodevalanchePaneKinds(current.root)[0]!
    current = closeCodevalanchePane(current, leastRecent)
  }
}

/** Closes `kind`; its parent split collapses into the sibling. Its tab on screen is kept for when it opens again. */
export function closeCodevalanchePane<K extends string>(layout: CodevalanchePaneLayout<K>, kind: K): CodevalanchePaneLayout<K> {
  const path = pathOfPane(layout.root, kind)
  if (path === null || !layout.root) return layout
  const next = {
    ...layout,
    focusOrder: layout.focusOrder.filter((entry) => entry !== kind),
    maximized: layout.maximized === kind ? null : layout.maximized,
  }
  if (path.length === 0) return { ...next, root: null, maximized: null }
  const parentPath = path.slice(0, -1)
  const sibling = nodeAt(layout.root, `${parentPath}${path.endsWith("0") ? "1" : "0"}`)!
  return { ...next, root: replaceAt(layout.root, parentPath, () => sibling) }
}

/** Closes every pane; the region's width and each kind's tab on screen are kept for the next time. */
export function closeAllCodevalanchePanes<K extends string>(layout: CodevalanchePaneLayout<K>): CodevalanchePaneLayout<K> {
  if (!layout.root) return layout
  return { ...layout, root: null, focusOrder: [], maximized: null }
}

/** The bar's button: an open kind closes, a closed one opens. */
export function toggleCodevalanchePane<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  kind: K,
  region: CodevalanchePaneSize | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): CodevalanchePaneLayout<K> {
  return isCodevalanchePaneOpen(layout, kind) ? closeCodevalanchePane(layout, kind) : openCodevalanchePane(layout, kind, region, limits)
}

export function focusCodevalanchePane<K extends string>(layout: CodevalanchePaneLayout<K>, kind: K): CodevalanchePaneLayout<K> {
  if (!isCodevalanchePaneOpen(layout, kind)) return layout
  if (layout.focusOrder[layout.focusOrder.length - 1] === kind) return layout
  return { ...layout, focusOrder: withFocus(layout.focusOrder, kind) }
}

/** Maximize fills the whole content area with `kind`; the same call restores it. */
export function toggleCodevalanchePaneMaximized<K extends string>(layout: CodevalanchePaneLayout<K>, kind: K): CodevalanchePaneLayout<K> {
  if (!isCodevalanchePaneOpen(layout, kind)) return layout
  const focused = focusCodevalanchePane(layout, kind)
  return { ...focused, maximized: layout.maximized === kind ? null : kind }
}

export function restoreCodevalanchePaneMaximized<K extends string>(layout: CodevalanchePaneLayout<K>): CodevalanchePaneLayout<K> {
  return layout.maximized === null ? layout : { ...layout, maximized: null }
}

export function setCodevalanchePaneActiveTab<K extends string>(layout: CodevalanchePaneLayout<K>, kind: K, tabId: string | null): CodevalanchePaneLayout<K> {
  if (layout.activeTabs[kind] === (tabId ?? undefined)) return layout
  const activeTabs: Partial<Record<K, string>> = { ...layout.activeTabs }
  if (tabId === null) delete activeTabs[kind]
  else activeTabs[kind] = tabId
  return { ...layout, activeTabs }
}

/**
 * The ratio a divider may take: no side below its subtree's minimum in a
 * region of `region`. Unknown sizes keep the ratio within a sane band only.
 */
function clampCodevalanchePaneSplitRatio<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  path: CodevalanchePaneSplitPath,
  ratio: number,
  region: CodevalanchePaneSize | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): number {
  const node = nodeAt(layout.root, path)
  const banded = Math.min(0.95, Math.max(0.05, Number.isFinite(ratio) ? ratio : 0.5))
  if (!node || node.type !== "split" || !region) return banded
  const frame = splitFrame(layout.root!, path, limits.gap)
  if (!frame) return banded
  const rect = resolveCodevalanchePaneFrame(frame, region)
  const length = (node.axis === "row" ? rect.width : rect.height) - limits.gap
  if (length <= 0) return banded
  const first = measureCodevalanchePaneMinimum(node.first, limits)
  const second = measureCodevalanchePaneMinimum(node.second, limits)
  const lower = (node.axis === "row" ? first.width : first.height) / length
  const upper = 1 - (node.axis === "row" ? second.width : second.height) / length
  if (lower > upper) return node.ratio
  return Math.min(upper, Math.max(lower, banded))
}

/** The frame of the node at `path`. */
function splitFrame<K extends string>(root: CodevalanchePaneNode<K>, path: CodevalanchePaneSplitPath, gap: number): CodevalanchePaneFrame | null {
  let node: CodevalanchePaneNode<K> = root
  let frame = FULL_FRAME
  for (const step of path) {
    if (node.type !== "split") return null
    if (node.axis === "row") {
      const firstWidth = scale(shift(frame.width, -gap), node.ratio)
      frame = step === "0"
        ? { ...frame, width: firstWidth }
        : { ...frame, x: shift(add(frame.x, firstWidth), gap), width: scale(shift(frame.width, -gap), 1 - node.ratio) }
    } else {
      const firstHeight = scale(shift(frame.height, -gap), node.ratio)
      frame = step === "0"
        ? { ...frame, height: firstHeight }
        : { ...frame, y: shift(add(frame.y, firstHeight), gap), height: scale(shift(frame.height, -gap), 1 - node.ratio) }
    }
    node = step === "0" ? node.first : node.second
  }
  return frame
}

/**
 * The ratio a divider dragged to `position` asks for: `position` is the
 * pointer's distance from the region's start edge along the divider's axis
 * (inline for a row split, block for a column one), in pixels.
 */
export function resolveCodevalanchePaneDividerRatio(
  divider: Pick<CodevalanchePaneDividerFrame, "axis" | "split">,
  position: number,
  region: CodevalanchePaneSize,
  gap: number = CODEVALANCHE_PANE_LAYOUT_LIMITS.gap,
): number {
  const rect = resolveCodevalanchePaneFrame(divider.split, region)
  const start = divider.axis === "row" ? rect.x : rect.y
  const length = (divider.axis === "row" ? rect.width : rect.height) - gap
  if (length <= 0) return 0.5
  return (position - start - gap / 2) / length
}

export function setCodevalanchePaneSplitRatio<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  path: CodevalanchePaneSplitPath,
  ratio: number,
  region: CodevalanchePaneSize | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): CodevalanchePaneLayout<K> {
  const node = nodeAt(layout.root, path)
  if (!node || node.type !== "split" || !layout.root) return layout
  const next = clampCodevalanchePaneSplitRatio(layout, path, ratio, region, limits)
  if (Math.abs(next - node.ratio) < 1e-6) return layout
  return { ...layout, root: replaceAt(layout.root, path, () => ({ ...node, ratio: next })) }
}

/**
 * The share a docked region may take. Use its usual width floor where there
 * is space, and its panes' compact minimum as space runs out.
 */
export function clampCodevalanchePaneRegionRatio<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  ratio: number,
  contentWidth: number | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): number {
  const banded = Math.min(0.85, Math.max(0.15, Number.isFinite(ratio) ? ratio : limits.regionStartRatio))
  if (!contentWidth || contentWidth <= 0) return banded
  const available = Math.max(0, contentWidth - limits.conversationMinWidth - limits.gap)
  const paneMinimum = Math.max(limits.paneMinWidth, measureCodevalanchePaneMinimum(layout.root, limits).width)
  const needed = Math.max(paneMinimum, Math.min(limits.regionMinWidth, available))
  return Math.min(available / contentWidth, Math.max(needed / contentWidth, banded))
}

export function setCodevalanchePaneRegionRatio<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  ratio: number,
  contentWidth: number | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): CodevalanchePaneLayout<K> {
  const next = clampCodevalanchePaneRegionRatio(layout, ratio, contentWidth, limits)
  return Math.abs(next - layout.regionRatio) < 1e-6 ? layout : { ...layout, regionRatio: next }
}

/** A layout that cannot fit alongside the conversation uses an overlay. */
export function isCodevalanchePaneContentNarrow(
  contentWidth: number | null,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
  root: CodevalanchePaneNode<string> | null = null,
): boolean {
  if (contentWidth === null || contentWidth <= 0) return false
  const paneWidth = measureCodevalanchePaneMinimum(root, limits).width
  const minimum = Math.max(limits.narrowContentWidth, limits.conversationMinWidth + limits.gap + paneWidth)
  return contentWidth < minimum
}

/** The region's docked width in a content area of `contentWidth`. */
export function resolveCodevalanchePaneRegionWidth<K extends string>(
  layout: CodevalanchePaneLayout<K>,
  contentWidth: number,
  limits = CODEVALANCHE_PANE_LAYOUT_LIMITS,
): number {
  return Math.round(clampCodevalanchePaneRegionRatio(layout, layout.regionRatio, contentWidth, limits) * contentWidth)
}

/* ------------------------------------------------------------------ *
 * Persistence shape
 * ------------------------------------------------------------------ */

/** Bumped when the stored shape changes; an older or newer shape falls back to "no panes". */
export const CODEVALANCHE_PANE_LAYOUT_SCHEMA_VERSION = 1

export type CodevalanchePaneLayoutDocument<K extends string = string> = {
  readonly schemaVersion: typeof CODEVALANCHE_PANE_LAYOUT_SCHEMA_VERSION
  readonly root: CodevalanchePaneNode<K> | null
  readonly regionRatio: number
  readonly focusOrder: readonly K[]
  readonly activeTabs: Readonly<Partial<Record<K, string>>>
}

const MAX_TREE_DEPTH = 8
const MAX_TAB_ID_LENGTH = 512

function readNode<K extends string>(value: unknown, known: ReadonlySet<K>, seen: Set<K>, depth: number): CodevalanchePaneNode<K> | null {
  if (!value || typeof value !== "object" || depth > MAX_TREE_DEPTH) return null
  const record = value as Record<string, unknown>
  if (record.type === "pane") {
    const kind = record.kind
    if (typeof kind !== "string" || !known.has(kind as K) || seen.has(kind as K)) return null
    seen.add(kind as K)
    return { type: "pane", kind: kind as K }
  }
  if (record.type !== "split") return null
  if (record.axis !== "row" && record.axis !== "column") return null
  const ratio = record.ratio
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null
  const first = readNode(record.first, known, seen, depth + 1)
  const second = readNode(record.second, known, seen, depth + 1)
  if (!first || !second) return null
  return { type: "split", axis: record.axis, ratio, first, second }
}

/**
 * Tolerant read of a stored layout. Anything this build cannot fully trust --
 * another schema version, an unknown or repeated kind, a broken split -- is
 * "no panes" (never an error and never a half-read tree); a missing focus
 * order or tab map costs only that part.
 */
export function normalizeCodevalanchePaneLayoutDocument<K extends string>(
  value: unknown,
  knownKinds: readonly K[],
): CodevalanchePaneLayout<K> {
  const empty = createEmptyCodevalanchePaneLayout<K>()
  if (!value || typeof value !== "object") return empty
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== CODEVALANCHE_PANE_LAYOUT_SCHEMA_VERSION) return empty
  const known = new Set(knownKinds)
  const regionRatio = typeof record.regionRatio === "number" && Number.isFinite(record.regionRatio)
    ? Math.min(0.85, Math.max(0.15, record.regionRatio))
    : CODEVALANCHE_PANE_LAYOUT_LIMITS.regionStartRatio
  const root = record.root === null || record.root === undefined ? null : readNode(record.root, known, new Set(), 0)
  const open = listCodevalanchePaneKinds(root)
  const storedFocus = Array.isArray(record.focusOrder)
    ? record.focusOrder.filter((kind): kind is K => typeof kind === "string" && open.includes(kind as K))
    : []
  const focusOrder = [...open.filter((kind) => !storedFocus.includes(kind)), ...new Set(storedFocus)]
  const activeTabs: Partial<Record<K, string>> = {}
  if (record.activeTabs && typeof record.activeTabs === "object") {
    for (const [kind, tabId] of Object.entries(record.activeTabs as Record<string, unknown>)) {
      // A closed pane's tab is kept too: it shows again when the pane opens.
      if (!known.has(kind as K) || typeof tabId !== "string" || !tabId || tabId.length > MAX_TAB_ID_LENGTH) continue
      activeTabs[kind as K] = tabId
    }
  }
  return { root, regionRatio, focusOrder, maximized: null, activeTabs }
}

/** What is stored: the tree with its ratios, the region's width, focus and tabs; never "maximized". */
export function serializeCodevalanchePaneLayout<K extends string>(layout: CodevalanchePaneLayout<K>): CodevalanchePaneLayoutDocument<K> {
  return {
    schemaVersion: CODEVALANCHE_PANE_LAYOUT_SCHEMA_VERSION,
    root: layout.root,
    regionRatio: Math.round(layout.regionRatio * 10_000) / 10_000,
    focusOrder: layout.focusOrder,
    activeTabs: layout.activeTabs,
  }
}
