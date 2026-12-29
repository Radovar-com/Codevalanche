import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import postcss from "postcss"
import selectorParser from "postcss-selector-parser"
import ts from "typescript"
import { reperInregistrat } from "../disciplina/gard-nou.mjs"
import { listFiles, REPO_ROOT } from "../ui-guard.mjs"

const TOKEN_SHEET = "app/styles/ui-tokens.css"
const RADIUS = new Map([
  ["--cv-radius-control", "6px"],
  ["--cv-radius-panel", "10px"],
  ["--cv-radius-surface", "14px"],
  ["--cv-radius-pill", "9999px"],
])
const RECIPES = new Set(["ui-hover-surface", "ui-hover-card", "ui-hover-primary", "ui-hover-destructive"])
const REGISTRIES = new Map([
  ["lib/ui/theme-tokens.ts", new Set(["CODEVALANCHE_BASE_TOKENS", "CODEVALANCHE_DARK_OVERRIDES", "CODEVALANCHE_STUDIO_LIGHT_OVERRIDES", "CODEVALANCHE_STUDIO_DARK_OVERRIDES"])],
  ["lib/ui/theme-derivation.ts", new Set(["CODEVALANCHE_THEME_SEED_PRESETS", "readableOn", "readableOnByContrast"])],
  ["lib/ui/theme-state.ts", new Set(["CODEVALANCHE_CODE_THEME_SEEDS", "CODEVALANCHE_CODE_THEME_ASSERTIONS"])],
  ["lib/ui/studio-palette.ts", new Set(["PALETTES"])],
  ["lib/ui/provider-brand-identity.ts", new Set(["PROVIDER_BRANDS"])],
  ["lib/companion/companionPetSprites.ts", new Set(["COMPANION_DECORATION_COLORS", "NINJA", "DRIP", "EMBER", "HOOT", "BOULDER", "SPROUT", "STACKBOT", "GREMLIN", "NULLGHOST"])],
  ["lib/ui/painted-colors.ts", new Set(["PAINTED_COLORS"])],
  ["app/studio/_components/codevalancheStudioProjectIcons.ts", new Set(["CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS", "CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR"])],
])
const RADIUS_PROPERTY = /^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/u
const HOVER_PROPERTY = /^(?:background(?:-.+)?|border(?:-.+)?|box-shadow|text-shadow|color|fill|stroke|outline(?:-.+)?|filter|--[\w-]*(?:bg|background|ink|color|border|fill|stroke|shadow|accent|ring)(?:-|$)[\w-]*)$/u
const HOVER_UTILITY = /^(?:bg|text|border|divide|fill|stroke|ring|outline|shadow|drop-shadow|brightness|contrast|saturate|accent|caret)(?:-|$)/u
const HEX = /(?<![\w&#-])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/giu
const RULES = {
  "raw-hex": "Folosește un token semantic de culoare.",
  "off-scale-radius": "Folosește --cv-radius-control, --cv-radius-panel, --cv-radius-surface sau --cv-radius-pill.",
  "custom-hover": "Folosește ui-hover-surface, ui-hover-card, ui-hover-primary sau ui-hover-destructive.",
}
const BASELINE_PATH = "scripts/design-tokens/guard-baseline.json"
const BASELINE_FORMAT = "codevalanche-design-system/v1"
// The initial rollout has no ancestor manifest. Its reviewed snapshot is fixed.
const INITIAL_BASELINE_HASH = "a8a2859010de4bd49e3c2024186d47eb3bc16d6f5b2ab5c0dfa83e0149fb92cb"

function isRadius(value) {
  const parts = value.trim().match(/var\([^)]*\)|[^\s/]+/gu) ?? []
  return parts.length > 0 && parts.every(part => {
    if (/^(?:0(?:px|rem|em|%)?|inherit|initial|unset|revert(?:-layer)?)$/u.test(part)) return true
    const token = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)\s]+)\s*)?\)$/u.exec(part)
    if (!token) return false
    const scale = RADIUS.get(token[1])
    if (scale) return token[2] === undefined || token[2] === scale
    return token[1] === "--cv-chat-radius" && token[2] === undefined
  })
}

function scanHex(value, report) {
  // An SVG fragment is an identifier. A fallback after url() is still paint.
  const paint = value.replace(/url\(\s*["']?#[\w-]+["']?\s*\)/giu, "")
  for (const match of paint.matchAll(HEX)) report("raw-hex", match[0].toLowerCase())
}

function splitUtility(candidate) {
  const pieces = []
  let depth = 0
  let start = 0
  for (let i = 0; i < candidate.length; i++) {
    const char = candidate[i]
    if (char === "[" || char === "(") depth++
    if (char === "]" || char === ")") depth--
    if (char === ":" && depth === 0) {
      pieces.push(candidate.slice(start, i))
      start = i + 1
    }
  }
  return [pieces, candidate.slice(start).replace(/^!|!$/gu, "")]
}

function scanUtilities(value, report, ancestorHover = false) {
  for (const candidate of value.match(/\S+/gu) ?? []) {
    const [variants, utility] = splitUtility(candidate)
    const arbitrary = /^\[([\w-]+):(.+)\]$/u.exec(utility)
    const rounded = /^rounded(?:-(?:[trblse]|[tblr][lr]|[se][se]))?(?:-(.*))?$/u.exec(utility)
    if (arbitrary && RADIUS_PROPERTY.test(arbitrary[1]) && !isRadius(arbitrary[2].replaceAll("_", " "))) {
      report("off-scale-radius", candidate)
    } else if (rounded) {
      const shape = rounded[1] ?? ""
      const named = /^(?:full|none|0|cv-(?:control|panel|surface|pill))$/u.test(shape)
      const value = shape.startsWith("[") && shape.endsWith("]") ? shape.slice(1, -1).replaceAll("_", " ") : ""
      const shorthand = /^\((--[\w-]+)\)$/u.exec(shape)
      if (!named && !isRadius(value) && !(shorthand && RADIUS.has(shorthand[1]))) report("off-scale-radius", candidate)
    }
    const hover = ancestorHover || variants.some(variant => /(?:^|-)hover(?:\/|$)|(?<![\w-]):hover(?![\w-])/u.test(variant))
    if (hover && (HOVER_UTILITY.test(utility) || (arbitrary && HOVER_PROPERTY.test(arbitrary[1])))) {
      report("custom-hover", candidate)
    }
  }
}

function recipeInCompound(nodes) {
  return nodes.some(node => (node.type === "class" && RECIPES.has(node.value))
    || (node.type === "pseudo" && [":is", ":where"].includes(node.value)
      && node.nodes.every(selector => recipeInCompound(selector.nodes))))
}

function selectorHover(selector) {
  let custom = false
  let shared = false
  if (!/:hover\b/u.test(selector)) return { custom, shared }
  const parsed = selectorParser().astSync(selector)
  parsed.walkPseudos(pseudo => {
    if (pseudo.value !== ":hover") return
    let top = pseudo
    let nestedTarget = false
    while (top.parent.parent !== parsed) {
      const ancestor = top.parent.parent
      if (ancestor.type === "pseudo" && ancestor.value === ":not") return
      nestedTarget ||= ancestor.type === "pseudo" && ancestor.value === ":has"
      top = ancestor
    }
    const nodes = top.parent.nodes
    const index = nodes.indexOf(top)
    const boundary = nodes.slice(0, index).findLastIndex(node => node.type === "combinator")
    const descendants = nodes.slice(index + 1).some(node => node.type === "combinator")
    const compound = nodes.slice(boundary + 1)
    if (!nestedTarget && !descendants && recipeInCompound(compound)) shared = true
    else custom = true
  })
  return { custom, shared }
}

function cssRegistry(file, prop, selector) {
  if (file === "app/studio-presentation.css" && /^--cv-(?:code-[\w-]+|ansi-[\w-]+|link|alert-important)$/u.test(prop)) {
    return selector.split(",").every(part => /^(?:\.dark )?\.(?:cv-agent-response|cv-agent-table-dialog|cv-diff)$/u.test(part.trim()))
  }
  // Only declarations on the palette roots can introduce raw values.
  const paletteRoot = /^(?:\s*(?::root(?:\[[^\]]+\])?|\.dark|\[data-theme=["'](?:light|dark)["']\])\s*)(?:,\s*(?::root(?:\[[^\]]+\])?|\.dark|\[data-theme=["'](?:light|dark)["']\])\s*)*$/u
  if (!paletteRoot.test(selector)) return false
  if (file === "app/globals.css") return prop.startsWith("--")
  if (file === "app/design-tokens.css") return prop.startsWith("--cv-color-")
  return file === "app/studio-palette.css" && prop.startsWith("--sb-")
}

function scanCss(file, source, add) {
  const css = postcss.parse(source, { from: file })
  const hoverCache = new Map()
  function selectorInfo(selector) {
    if (!hoverCache.has(selector)) hoverCache.set(selector, selectorHover(selector))
    return hoverCache.get(selector)
  }
  function ancestry(node) {
    const context = []
    let hover = false
    let nesting = 0
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.type === "rule") {
        context.unshift(parent.selector)
        const status = selectorInfo(parent.selector)
        hover ||= status.custom || (status.shared && (file !== TOKEN_SHEET || nesting > 0))
        nesting++
      } else if (parent.type === "atrule") {
        context.unshift("@" + parent.name + " " + parent.params)
        hover ||= parent.name === "variant" && /\bhover\b/u.test(parent.params)
      }
    }
    return { context: context.join(" → "), hover }
  }
  css.walk(node => {
    if (node.type === "decl") {
      const { value, source: position } = node
      const prop = node.prop.startsWith("--") ? node.prop : node.prop.toLowerCase()
      const { context, hover } = ancestry(node)
      const report = (rule, item) => add(rule, item, position.start.line, context + " → " + prop)
      if (!cssRegistry(file, prop, node.parent.selector ?? "")) scanHex(value, report)
      if ((RADIUS_PROPERTY.test(prop) && !isRadius(value)) ||
          (RADIUS.has(prop) && (file !== TOKEN_SHEET || value !== RADIUS.get(prop)))) {
        report("off-scale-radius", value)
      }
      if (hover && HOVER_PROPERTY.test(prop)) report("custom-hover", prop + ": " + value)
    } else if (node.type === "atrule" && node.name === "apply") {
      const { context, hover } = ancestry(node)
      const report = (kind, item) => add(kind, item, node.source.start.line, context + " → @apply")
      scanHex(node.params, report)
      scanUtilities(node.params, report, hover)
    }
  })
}

function cssPropertyName(value) {
  return value.replace(/[A-Z]/gu, char => "-" + char.toLowerCase())
}

function scanScript(file, source, add) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const allowed = REGISTRIES.get(file)
  const owners = []
  const attrs = []
  const properties = []
  const line = node => ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
  const context = local => [...owners, ...properties, ...attrs, local].filter(Boolean).join(" → ")
  const name = node => node.name?.text
  const literal = node => ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
  const valueOf = node => literal(node) ? node.text : node.getText(ast)
  const styleAccess = node => ts.isPropertyAccessExpression(node.expression) && name(node.expression) === "style"
  const pointerHover = () => attrs.some(attr => /^on(?:Mouse|Pointer)(?:Enter|Leave|Over|Out)$/u.test(attr))
  function inspectStyle(node, property, value, hover) {
    const cssProperty = cssPropertyName(property)
    const reserved = RADIUS.has(cssProperty)
    const radius = RADIUS_PROPERTY.test(cssProperty)
    if (!reserved && !radius && !(hover && HOVER_PROPERTY.test(cssProperty))) return
    const paint = valueOf(value)
    const owner = context(properties.at(-1) === property ? "" : property)
    if (reserved || (radius && !isRadius(paint))) add("off-scale-radius", paint, line(node), owner)
    if (hover && HOVER_PROPERTY.test(cssProperty)) {
      add("custom-hover", cssProperty + ": " + paint, line(node), owner)
    }
  }
  function visit(node) {
    const owner = (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && name(node)
    const attr = ts.isJsxAttribute(node) && name(node)
    const property = ts.isPropertyAssignment(node) && name(node)
    if (owner) owners.push(owner)
    if (attr) attrs.push(attr)
    if (property) properties.push(property)

    const report = (rule, value) => add(rule, value, line(node), context())
    if (literal(node)) {
      if (!allowed || !owners.some(owner => allowed.has(owner))) {
        if (!["href", "src", "xlinkHref"].includes(attrs.at(-1))) scanHex(node.text, report)
      }
      scanUtilities(node.text, report)
    }
    if (property) {
      const hover = properties.slice(0, -1).some(key => {
        const status = selectorHover(key)
        return status.custom || status.shared
      })
      inspectStyle(node, property, node.initializer, hover)
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && styleAccess(node.left)) {
      inspectStyle(node, name(node.left), node.right, pointerHover())
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isPropertyAccessExpression(node.expression)
        && name(node.expression) === "setProperty" && styleAccess(node.expression) && ts.isStringLiteralLike(node.arguments[0])) {
      inspectStyle(node, node.arguments[0].text, node.arguments[1], pointerHover())
    }
    ts.forEachChild(node, visit)
    if (property) properties.pop()
    if (attr) attrs.pop()
    if (owner) owners.pop()
  }
  visit(ast)
}

export function scanDesignSystem(file, source) {
  const findings = []
  const add = (rule, value, line, context) => findings.push({ path: file, rule, value, line, context: context.replace(/\s+/gu, " ").trim() })
  if (file.endsWith(".css")) scanCss(file, source, add)
  else scanScript(file, source, add)
  return findings
}

const identity = ({ path, rule, context, value }) => JSON.stringify([path, rule, context, value])

export function summarize(findings) {
  const counts = new Map()
  for (const finding of findings) {
    const key = identity(finding)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.keys()].sort().map(key => [...JSON.parse(key), counts.get(key)])
}

function unpack([path, rule, context, value]) {
  return { path, rule, context, value }
}

export function compareDesignSystem(current, baseline) {
  const available = new Map(baseline.map(row => [identity(unpack(row)), row[4]]))
  const fresh = []
  for (const finding of current) {
    const key = identity(finding)
    const count = available.get(key) ?? 0
    if (count > 0) available.set(key, count - 1)
    else fresh.push(finding)
  }
  const stale = baseline.flatMap(row => {
    const finding = unpack(row)
    return Array.from({ length: available.get(identity(finding)) ?? 0 }, () => finding)
  })
  return { new: fresh, stale }
}

export function collectDesignSystem(root = REPO_ROOT) {
  return listFiles(root).filter(file => !/\.(?:test|spec|stories)\.[cm]?[jt]sx?$/u.test(file))
    .flatMap(file => scanDesignSystem(file, readFileSync(path.join(root, file), "utf8")))
}

export function formatBaseline(rows) {
  return '{\n  "format": "' + BASELINE_FORMAT + '",\n  "findings": [\n'
    + rows.map(row => "    " + JSON.stringify(row)).join(",\n") + "\n  ]\n}\n"
}

function parseBaseline(source) {
  const { format, findings } = JSON.parse(source)
  if (format !== BASELINE_FORMAT || !Array.isArray(findings)
      || findings.some(row => !Array.isArray(row) || row.length !== 5 || !Object.hasOwn(RULES, row[1])
        || row.slice(0, 4).some(part => typeof part !== "string")
        || !Number.isSafeInteger(row[4]) || row[4] < 1)
      || new Set(findings.map(row => identity(unpack(row)))).size !== findings.length) {
    throw new Error("Inventarul design system are un format invalid.")
  }
  return findings
}

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 }).trim()
}

function previousBaseline(root, revision) {
  const asked = git(root, "rev-parse", "--verify", "--end-of-options", (revision && !/^0+$/u.test(revision) ? revision : "HEAD") + "^{commit}")
  // The inventory restarts only at a delivered commit named in config/rebazari-liste.json (a protected file).
  // An older base is judged from that commit, and from there the inventory only shrinks.
  const restart = reperInregistrat(root, "design-system", BASELINE_PATH)
  const commit = restart && git(root, "merge-base", restart, asked) !== restart ? restart : asked
  const exists = git(root, "ls-tree", commit, "--", BASELINE_PATH)
  return exists ? parseBaseline(git(root, "show", commit + ":" + BASELINE_PATH)) : undefined
}

function describe(finding) {
  const { path: file, line, context, rule, value } = finding
  return file + (line ? ":" + line : "") + " [" + rule + "] " + JSON.stringify(value) + " (" + context + ")"
}

export function runDesignSystem(root = REPO_ROOT, { tighten = false, base = process.env.DESIGN_SYSTEM_BASE } = {}) {
  const baselineFile = path.join(root, BASELINE_PATH)
  const baseline = parseBaseline(readFileSync(baselineFile, "utf8"))
  const previous = previousBaseline(root, base)
  const recorded = baseline.flatMap(row => Array.from({ length: row[4] }, () => unpack(row)))
  const digest = createHash("sha256").update(formatBaseline(baseline)).digest("hex")
  if (previous) {
    const additions = compareDesignSystem(recorded, previous).new
    if (additions.length) {
      for (const finding of additions) console.error("Inventar extins: " + describe(finding))
      return 1
    }
  } else if (digest !== INITIAL_BASELINE_HASH) {
    console.error("Inventarul inițial diferă de cel aprobat.")
    return 1
  }

  const current = collectDesignSystem(root)
  const result = compareDesignSystem(current, baseline)
  for (const finding of result.new) console.error(describe(finding) + " " + RULES[finding.rule])
  if (tighten && !result.new.length && result.stale.length && previous) {
    writeFileSync(baselineFile, formatBaseline(summarize(current)))
    result.stale = []
  }
  if (result.stale.length) {
    for (const finding of result.stale) console.error("Intrare rămasă în inventar: " + describe(finding))
    console.error("Redu inventarul cu npm run verifica:schimbarea -- --suita check:design-system -- --tighten.")
  }
  const totals = new Map(Object.keys(RULES).map(rule => [rule, 0]))
  for (const finding of current) totals.set(finding.rule, totals.get(finding.rule) + 1)
  console.log("Design system: " + [...totals].map(([rule, count]) => rule + ": " + count).join(", ")
    + ". Noi: " + result.new.length + ". Intrări de eliminat: " + result.stale.length + ".")
  return result.new.length || result.stale.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== "--tighten")) throw new Error("Usage: node scripts/design-tokens/guard.mjs [--tighten]")
  process.exitCode = runDesignSystem(REPO_ROOT, { tighten: args.includes("--tighten") })
}
