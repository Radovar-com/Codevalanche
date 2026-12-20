/** Read only original source locations. The isolated document never supplies markup to save. */
import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5"

import { dimensions, frameCss, readFrameStyle, validFrames, type Board, type BoardFrame, type FrameBox } from "./codevalanchePageLayout.ts"

export type PageChange = { layout?: FrameBox; selector: string; styles?: Record<string, string>; text?: string; value?: string }
type Field = { label: string; type: "color" | "range" | "checkbox" | "text" | "select"; options?: {value:string; label:string}[]; min: number; max: number; step: number; value: string }
type Target = { selector: string; node: Tree.Element; text?: string; field?: Field }
export type PageIndex = ReturnType<typeof indexEditablePage>

const attr = (node: Tree.Element, name: string) => node.attrs.find(a => a.name === name)?.value
const editableText = /^(?:h[1-6]|a|button|span|div|p|label|li|td|th|strong|em|small|b|i|u|s|blockquote|summary|dt|dd|caption|figcaption|pre|code|time|legend|section|article|header|footer)$/u
const excluded = /^(?:script|style|template|noscript|iframe|object|embed|textarea|title|xmp|plaintext|noembed|noframes|meta|link|base|option)$/u

const optionsOf = (node: Tree.Element) => node.childNodes.filter((n): n is Tree.Element=>"tagName" in n && n.tagName === "option")
function adjustment(node: Tree.Element): Field | undefined {
  if ((node.tagName !== "input" && node.tagName !== "select") || attr(node, "disabled") !== undefined) return
  const label = attr(node, "data-cv-adjust")?.trim().slice(0, 60)
  const type = attr(node, "type"), value = attr(node, "value") ?? ""
  if (!label) return
  const defaults = { label, min: 0, max: 0, step: 1 }
  if (node.tagName === "select") {
    if (attr(node,"multiple") !== undefined) return
    const children = optionsOf(node)
    const options = children.map(option=>({
      value: attr(option,"value") ?? "", label: option.childNodes.map(n=>"value" in n?n.value:"").join("").trim().slice(0,80)
    }))
    if (options.length < 1 || options.length > 32 || options.some(o=> !o.value || o.value.length > 120 || !o.label)
      || new Set(options.map(o=>o.value)).size !== options.length || children.some(n=>attr(n,"disabled")!==undefined)) return
    return {...defaults,type:"select",options,value:options[Math.max(0,children.findLastIndex(n=>attr(n,"selected")!==undefined))].value}
  }
  if (type === "checkbox") return {...defaults,type,value:String(attr(node,"checked")!==undefined)}
  if (type === "text" && value.length <= 120) return {...defaults,type,value}
  if (type !== "range" && type !== "color") return
  if (type === "color") return /^#[0-9a-f]{6}$/iu.test(value) ? { label, type, value, min: 0, max: 0, step: 1 } : undefined
  const min = Number(attr(node,"min") ?? 0), max = Number(attr(node,"max") ?? 100), step = Number(attr(node,"step") ?? 1)
  if (!value || ![min,max,step,Number(value)].every(Number.isFinite) || step <= 0 || max <= min || Number(value) < min || Number(value) > max) return
  return { label, type, value, min, max, step }
}

function readBoard(targets: Map<string, Target>): Board | undefined {
  const boards = [...targets.values()].filter(t => attr(t.node, "data-cv-board") !== undefined)
  if (boards.length !== 1) return
  const root = boards[0]
  const children = [...targets.values()].filter(t => t.node.parentNode === root.node)
  const frames: BoardFrame[] = []
  for (const { node, selector } of children) {
    const label = attr(node,"data-cv-frame")?.trim().slice(0, 60)
    const box = readFrameStyle(attr(node,"style") ?? "")
    if (!label || !box || !/^(?:section|article|div|aside|figure)$/u.test(node.tagName)) return
    frames.push({ selector, label, ...box })
  }
  if (validFrames(frames)) return { selector: root.selector, frames }
}

export function indexEditablePage(source: string) {
  const page = parse(source, { sourceCodeLocationInfo: true })
  const html = page.childNodes.find((n): n is Tree.Element => "tagName" in n && n.tagName === "html")!
  const body = html.childNodes.find((n): n is Tree.Element => "tagName" in n && n.tagName === "body")
  const targets = new Map<string, Target>()
  const fields: (Target & { field: Field })[] = []
  targets.set("html", { selector: "html", node: html })
  let visited = 0
  function walk(parent: Tree.Element, path: string, depth: number) {
    if (depth > 12) return
    const counts = new Map<string, number>()
    for (const node of parent.childNodes) {
      if (++visited > 30000) return
      if (!("tagName" in node)) continue
      const tag = node.tagName
      const n = (counts.get(tag) ?? 0) + 1
      counts.set(tag, n)
      if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !/^[a-z][a-z0-9-]*$/u.test(tag) || excluded.test(tag)) continue
      const selector = path + " > " + tag + ":nth-of-type(" + n + ")"
      const loc = node.sourceCodeLocation
      if (loc?.startTag) {
        const child = node.childNodes[0]
        const text = editableText.test(tag) && node.childNodes.length === 1 && child && "value" in child && child.sourceCodeLocation && child.value.length <= 4000 ? child.value : undefined
        const field = adjustment(node)
        const target = { node, selector, text, field }
        targets.set(selector, target)
        if (field && fields.length < 16) fields.push({ ...target, field })
      }
      walk(node, selector, depth + 1)
    }
  }
  if (body) walk(body, "body", 1)
  const doctype = page.childNodes.find(n => n.nodeName === "#documentType")
  const board = source.includes("data-cv-board") ? readBoard(targets) : undefined
  return { targets, fields, board, source, afterDoctype: doctype?.sourceCodeLocation?.endOffset ?? 0 }
}

export const fontOptions = ["var(--page-font,system-ui)", "system-ui", "Georgia,serif", "var(--page-font-mono,monospace)"]
const escapeText = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const escapeAttribute = (s: string) => escapeText(s).replaceAll('"', "&quot;")

function validStyle(name: string, value: string) {
  if (["--page-accent","color","background-color"].includes(name)) return /^#[0-9a-f]{6}$/iu.test(value)
  if (name === "font-family" || name === "--page-font") return fontOptions.includes(value)
  if (name === "font-weight") return /^[1-9]\d\d$/u.test(value) && Number(value) <= 900
  return (name === "padding" || name === "font-size") && /^\d{1,2}px$/u.test(value)
}

export function currentFrames(board: Board, changes: readonly PageChange[]) {
  return board.frames.map(frame => {
    const box = changes.find(row => row.selector === frame.selector)?.layout
    return box ? { ...frame, x: box.x, y: box.y, w: box.w, h: box.h } : frame
  })
}

export function applyLayout(board: Board, changes: readonly PageChange[], frames: BoardFrame[]) {
  if (frames.length !== board.frames.length || !validFrames(frames)) throw Error("Invalid frame layout")
  const rows = new Map(changes.map(row => [row.selector, row]))
  board.frames.forEach(({ selector, ...base }, i) => {
    const frame = frames[i]
    if (frame.selector !== selector) throw Error("Unexpected frame")
    const row: PageChange = { ...rows.get(selector), selector }
    if (dimensions.some(k => frame[k] !== base[k])) {
      const { x, y, w, h } = frame
      row.layout = { x, y, w, h }
    } else delete row.layout
    if (row.layout || row.value !== undefined || row.text !== undefined || Object.keys(row.styles ?? {}).length) rows.set(selector, row)
    else rows.delete(selector)
  })
  return [...rows.values()]
}

export function previewChanges(changes: readonly PageChange[]) {
  return changes.map(row => row.layout ? { selector: row.selector, text: row.text, styles: { ...row.styles, ...frameCss(row.layout) } } : row)
}

/** Materialize only explicit user changes. Preserve scripts, comments and unrelated bytes verbatim. */
export function editedPageSource(index: PageIndex, changes: readonly PageChange[]) {
  const board = index.board
  if (changes.some(c => c.layout) && (!board || !validFrames(currentFrames(board, changes)))) throw Error("Invalid frame layout")
  const patches: { start: number; end: number; insert: string }[] = []
  for (const change of changes) {
    const target = index.targets.get(change.selector)
    if (!target) throw Error("Unknown target")
    const { node, field } = target
    const location = node.sourceCodeLocation
    const setAttribute = (name: string, value: string) => {
      const pair = name + '="' + escapeAttribute(value) + '"'
      const range = location?.attrs?.[name]
      if (range) patches.push({ start: range.startOffset, end: range.endOffset, insert: pair })
      else if (location?.startTag) {
        const start = location.startTag.startOffset + node.tagName.length + 1
        patches.push({ start, end: start, insert: " " + pair })
      } else if (node.tagName === "html") {
        patches.push({ start: index.afterDoctype, end: index.afterDoctype, insert: "<html " + pair + ">" })
      } else throw Error("No authored tag")
    }
    if (change.text !== undefined) {
      const range = node.childNodes[0]?.sourceCodeLocation
      if (!range || target.text === undefined || change.text.length > 4000) throw Error("No editable text")
      patches.push({ start: range.startOffset, end: range.endOffset, insert: escapeText(change.text) })
    }
    if (change.value !== undefined) {
      const flag = (el:Tree.Element, name:string, on:boolean) => {
        const loc = el.sourceCodeLocation, range = loc?.attrs?.[name]
        if (range && !on) patches.push({start:range.startOffset,end:range.endOffset,insert:""})
        if (!range && on && loc?.startTag) {
          const start = loc.startTag.startOffset + el.tagName.length + 1
          patches.push({start,end:start,insert:" "+name})
        }
      }
      if (field?.type==="checkbox" && ["true","false"].includes(change.value)) flag(node,"checked",change.value==="true")
      else if (field?.type==="select" && field.options?.some(o=>o.value===change.value)) {
        for (const option of optionsOf(node)) flag(option,"selected",attr(option,"value")===change.value)
      } else if (field?.type==="text" && change.value.length <= 120 && !/[\r\n\0]/u.test(change.value)) setAttribute("value",change.value)
      else {
      if (!field || !(field.type === "color" ? /^#[0-9a-f]{6}$/iu.test(change.value)
        : field.type === "range" && change.value !== "" && Number(change.value) >= field.min && Number(change.value) <= field.max)) throw Error("Invalid adjustment")
      setAttribute("value", change.value)
      }
    }
    const styles = Object.entries(change.styles ?? {})
    if (styles.length || change.layout) {
      let before = attr(node, "style") || ""
      if (change.layout) {
        if (!board?.frames.some(frame => frame.selector === change.selector)) throw Error("Unexpected frame")
        const css = frameCss(change.layout)
        before = before.replace(/((?:^|;)\s*(--cv-[xywh]):\s*)\d+/gu, (_, prefix, name) => prefix + css[name])
      }
      let style = styles.length ? withoutProperties(before,new Set(styles.map(([name])=>name))) : before
      for (const [name,value] of styles) {
        if (!validStyle(name, value)) throw Error("Unsupported style")
        style += name + ":" + value + "!important;"
      }
      setAttribute("style", style)
    }
  }
  let cursor = 0
  const pieces: string[] = []
  for (const patch of patches.sort((a,b) => a.start - b.start)) {
    if (patch.start < cursor) throw Error("Overlapping edits")
    pieces.push(index.source.slice(cursor, patch.start), patch.insert)
    cursor = patch.end
  }
  return pieces.join("") + index.source.slice(cursor)
}

function withoutProperties(css:string, keys:Set<string>) {
  let quote="",depth=0,start=0,out=""
  for (let i=0;i<=css.length;i++) {
    const ch=css[i]
    if (ch==="\\") {i++; continue}
    if (quote) { if (ch===quote) quote=""; continue }
    if (ch==="'" || ch==='"') {quote=ch;continue}
    if (ch==="/" && css[i+1]==="*") {const end=css.indexOf("*/",i+2);if(end<0) throw Error();i=end+1;continue}
    if(ch==="(") depth++
    if(ch===")") depth--
    if((ch===";" || i===css.length) && !depth) {
      const row=css.slice(start,i)
      const name=row.split(":",1)[0].trim()
      if (row.trim() && !keys.has(name.startsWith("--")?name:name.toLowerCase())) out+=row+";"
      start=i+1
    }
  }
  if(quote || depth) throw Error("Incomplete declaration")
  return out
}

export type ElementAction = "earlier" | "later" | "remove"
export function sibling(target: Target, direction: "earlier"|"later") {
  const elements=target.node.parentNode?.childNodes.filter((n): n is Tree.Element=>"tagName" in n) ?? []
  const other=elements[elements.indexOf(target.node)+(direction==="earlier"?-1:1)]
  if (other?.sourceCodeLocation?.endTag && !excluded.test(other.tagName)) return other.sourceCodeLocation
}
export function restructure(source:string, selector:string, action:ElementAction) {
  const target=indexEditablePage(source).targets.get(selector)
  const loc=target?.node.sourceCodeLocation
  if (target?.text===undefined || !loc?.endTag || attr(target.node,"data-cv-frame")!==undefined) throw Error("Unsafe structural edit")
  const {startOffset:a,endOffset:b}=loc
  if (action==="remove") return source.slice(0,a)+source.slice(b)
  const other=sibling(target,action)
  if (!other) throw Error("No authored sibling")
  const text=source.slice(a,b)
  if(action==="earlier" && other.endOffset <= a) return source.slice(0,other.startOffset)+text+source.slice(other.startOffset,a)+source.slice(b)
  if(action==="later" && other.startOffset >= b) return source.slice(0,a)+source.slice(b,other.endOffset)+text+source.slice(other.endOffset)
  throw Error("Overlapping elements")
}
