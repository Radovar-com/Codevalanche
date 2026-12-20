import { execFileSync } from "node:child_process"
import { lstatSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import colorNames from "color-name"
import postcss from "postcss"
import ts from "typescript"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const ROOTS = ["app", "components", "hooks", "lib", "web-remote", "public", "logo", "desktop", "installer-redesign-proof",
  "scripts/generate-codevalanche-installer-hero-assets.mjs"]
const EXCLUDED = /(?:^|\/)(?:tests?|testdata|__tests__|fixtures|__fixtures__|node_modules|target)(?:\/|$)|(?:\.(?:test|spec|stories)\.[cm]?[jt]sx?|_tests\.rs)$|^app\/(?:vitrina|studio\/vitrina|internal\/design-tokens)\//u
const SOURCE = /\.(?:[cm]?[jt]sx?|css|svg|html?|nsi|nsh|rs|swift|kt|xml|json|xaml)$/iu
const ASSET = /\.(?:png|jpe?g|webp|avif|gif|bmp|ico|icns|svgz|mp4|webm|woff2?|ttf|otf|pdf)$/iu
const HEX = /(?<![\w/#])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/giu
const FUNCTION = /\b(?:rgba?|hsla?|hwb|(?:ok)?lab|(?:ok)?lch|color(?:-mix)?|light-dark|device-cmyk)\((?:[^()]|\([^()]*(?:\([^()]*\)[^()]*)*\))*\)/giu
const TOKEN = /var\(\s*(--[\w-]+)/gu
const COLOR_PROPERTY = /(?:^|[-_])(?:colors?|background|fill|stroke|shadow|palette|outline|accent|tint|foreground|decoration|caret|flood|lighting|border|ring)(?:$|[-_])/iu
const COLOR_TOKEN = /^--(?:color-|.*(?:foreground|surface|danger|warning|success|accent|canvas|palette|color|overlay|background|border|shadow|tint|highlight|ink|muted|subtle)|(?:cv|ui|sb|ansi|chart)-(?:fg|bg|info|blue|green|red|amber|\d+)(?:-|$))/iu
const NON_COLOR = /(?:-width|-size|-radius|-style|-offset|-duration|-opacity|-align|-position|-repeat|-clip|-origin|-image-rendering|-dasharray|-dashoffset|-linecap|-linejoin|-miterlimit)$/iu
const CSS_KEYWORDS = new Set([...Object.keys(colorNames), "transparent", "currentcolor", "canvas", "canvastext", "field", "fieldtext",
  "linktext", "visitedtext", "activetext", "buttonface", "buttontext", "buttonborder", "highlight", "highlighttext", "mark", "marktext",
  "selecteditem", "selecteditemtext", "accentcolor", "accentcolortext", "graytext"])
const ARBITRARY = /(?:^|[\s:'"`])(?:!?)(?:bg|text|border(?:-[xysetrbl])?|divide|outline|ring(?:-offset)?|shadow|fill|stroke|accent|caret|decoration|from|via|to|placeholder)-\[([^\]]+)\]/gu
const EMBEDDED_COLOR = /\b(color|background(?:-color)?|fill|stroke|stop-color|flood-color|lighting-color|border(?:-color)?|outline(?:-color)?|shadow)\s*[:=]\s*([^;{}"'<>\r\n]+)/giu
const MARKUP_COLOR = /\b(color|background(?:-color)?|fill|stroke|stop-color|flood-color|lighting-color)\s*=\s*["']([^"']+)["']/giu

function hex(value) {
  const digits = value.slice(1).toUpperCase()
  return "#" + (digits.length < 5 ? [...digits].map(digit => digit + digit).join("") : digits)
}

function rgbHex(values) {
  if (values.length !== 3 && values.length !== 4) return null
  if (values.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null
  const channels = values.at(-1) === 255 && values.length === 4 ? values.slice(0, 3) : values
  return "#" + channels.map(channel => channel.toString(16).padStart(2, "0")).join("").toUpperCase()
}

function property(name = "") {
  return name.replace(/[A-Z]/gu, character => "-" + character.toLowerCase())
}

function colorProperty(name) {
  return /^(?:fill|stroke)-style$/u.test(name) || (COLOR_PROPERTY.test(name) && !NON_COLOR.test(name))
}

function colorContext(node, ast) {
  const owner = node.parent
  if (ts.isPropertyAssignment(owner) || ts.isVariableDeclaration(owner) || ts.isJsxAttribute(owner)) {
    return owner.name.getText(ast).replace(/^['"]|['"]$/gu, "")
  }
  if (ts.isBinaryExpression(owner) && owner.right === node && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(owner.left)) {
    return owner.left.name.text
  }
  if (ts.isCallExpression(owner) && owner.arguments[1] === node && ts.isPropertyAccessExpression(owner.expression)) {
    const method = owner.expression.name.text
    if (method === "addColorStop") return "color"
    if (method === "setProperty" && ts.isStringLiteralLike(owner.arguments[0])) return owner.arguments[0].text
  }
  return ""
}

export function scanVitrinaColorSource(file, source, utilities = {}) {
  const entries = []
  const add = (kind, value, line, context = "", preview = "") => {
    entries.push({ kind, value, preview, line, context })
  }
  function read(value, line, context = "", named = false) {
    const paint = value.replace(/url\([^)]*\)|\b(?:https?|data):[^\s"'`]+/giu, " ").replace(/%23(?=[\da-f]{3})/giu, "#")
    for (const match of paint.matchAll(HEX)) add("literal", hex(match[0]), line, context, hex(match[0]))
    for (const match of paint.matchAll(FUNCTION)) {
      const css = match[0].replace(/\s+/gu, " ")
      if (css.length <= 240) add("literal", css, line, context, css)
    }
    for (const match of paint.matchAll(TOKEN)) {
      if (named || COLOR_TOKEN.test(match[1])) add("token", match[1], line, context)
    }
    if (!named) return
    const words = paint.replace(/#[\da-f]+|--[\w-]+/giu, " ")
    for (const match of words.matchAll(/\b[a-z]+\b/giu)) {
      const word = match[0].toLowerCase()
      if (CSS_KEYWORDS.has(word)) add("literal", word, line, context, word)
    }
  }

  function readMarkup(value, line) {
    for (const match of value.matchAll(MARKUP_COLOR)) read(match[2], line, match[1], true)
    for (const match of value.matchAll(EMBEDDED_COLOR)) read(match[2], line, match[1], true)
  }

  if (/\.css$/iu.test(file)) {
    postcss.parse(source, { from: file }).walkDecls(declaration => {
      const { prop, value } = declaration
      const line = declaration.source.start.line
      const named = colorProperty(prop) || COLOR_TOKEN.test(prop)
      const before = entries.length
      read(value, line, prop, named)
      if (prop.startsWith("--") && (named || entries.slice(before).some(entry => entry.kind === "literal"))) {
        add("token", prop, line, declaration.parent.selector ?? declaration.parent.name ?? "")
      }
    })
  } else if (/\.[cm]?[jt]sx?$/iu.test(file)) {
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    function walk(node) {
      if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) {
        const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
        const label = colorContext(node, ast)
        const labelPaint = property(label)
        if (/_rgb$/iu.test(label) && /^\s*\d{1,3}(?:\s*,\s*\d{1,3}){2}\s*$/u.test(node.text)) {
          const value = rgbHex(node.text.split(",").map(Number))
          if (value) add("literal", value, line, label, value)
        }
        if (/^--[\w-]+$/u.test(node.text) && COLOR_TOKEN.test(node.text)) add("token", node.text, line, label)
        for (const [index, value] of node.text.split(/\r?\n/u).entries()) {
          read(value.replace(ARBITRARY, " "), line + index, label, colorProperty(labelPaint) || COLOR_TOKEN.test(label))
          for (const match of value.matchAll(ARBITRARY)) {
            const paint = match[1].replaceAll("_", " ")
            if (!/^[-+]?\d/u.test(paint)) read(paint, line + index, match[0].trim(), true)
          }
          readMarkup(value, line + index)
          for (const match of value.matchAll(/\b(\w+_RGB)\s*=\s*["'](\d{1,3}(?:\s*,\s*\d{1,3}){2})["']/gu)) {
            const color = rgbHex(match[2].split(",").map(Number))
            if (color) add("literal", color, line + index, match[1], color)
          }
          for (const match of value.matchAll(/\bdata:image\/svg\+xml(?:;charset=[\w-]+)?(;base64)?,([^\s"'`]+)/giu)) {
            try {
              const svg = match[1] ? Buffer.from(match[2], "base64").toString("utf8") : decodeURIComponent(match[2])
              readMarkup(svg, line + index)
            } catch {
              // The malformed URI itself supplies no visible color.
            }
          }
          for (const word of value.split(/\s+/u)) {
            const utility = /(?:^|:)[!~]?(?:bg|text|border(?:-[xysetrbl])?|divide|outline|ring(?:-offset)?|shadow|fill|stroke|accent|caret|decoration|from|via|to|placeholder)-([\w-]+)(?:\/(\d{1,3}))?[!"']?$/u.exec(word)
            if (utility && Object.hasOwn(utilities, utility[1])) {
              const fallback = utilities[utility[1]]
              const color = CSS_KEYWORDS.has(fallback.toLowerCase()) && !["black", "white"].includes(utility[1])
                ? fallback : `var(--color-${utility[1]}, ${fallback})`
              const preview = utility[2] ? `color-mix(in oklab, ${color} ${utility[2]}%, transparent)` : color
              add("utility", utility[0].replace(/^:/u, ""), line + index, label, preview)
            }
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(ast)
  } else if (/\.ns[hi]$/iu.test(file)) {
    for (const [index, line] of source.split(/\r?\n/u).entries()) {
      const match = /^\s*!define\s+((?:CV_|MUI_)\w+)\s+(?:"([\da-f]{6})"|0x([\da-f]{6}))\s*(?:;|$)/iu.exec(line)
      if (!match || (match[3] && !match[1].includes("BGR"))) continue
      const value = match[2] ?? match[3].match(/../gu).reverse().join("")
      add("native", hex("#" + value), index + 1, match[1], hex("#" + value))
    }
  } else {
    const text = source.replace(/<!--[\s\S]*?-->/gu, comment => comment.replace(/[^\n]/gu, " "))
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      if (/^\s*(?:\/\/|\/\*|\*)/u.test(line)) continue
      read(line, index + 1)
      readMarkup(line, index + 1)
      if (file.endsWith("/app_badge.rs")) {
        const rgb = /\(channel, background\) in \[(\d+(?:\.0)?(?:,\s*\d+(?:\.0)?){2})\]/u.exec(line)
        const color = rgb && rgbHex(rgb[1].split(",").map(Number))
        if (color) add("literal", color, index + 1, "badge background", color)
      }
      if (file.endsWith("/desktop_integration/tray.rs")) {
        const rgba = /Some\(\[((?:0x[\da-f]{2},\s*){3}0x[\da-f]{2})\]\)/iu.exec(line)
        const color = rgba && rgbHex(rgba[1].split(",").map(Number))
        if (color) add("literal", color, index + 1, "tray badge", color)
      }
    }
  }
  return entries
}

function utilityPalette(root, files) {
  const values = { transparent: "transparent", current: "currentColor" }
  const defaults = fileURLToPath(import.meta.resolve("tailwindcss/theme.css"))
  const read = (source, from) => postcss.parse(source, { from }).walkDecls(/^--color-/u, declaration => {
    if (declaration.parent.type === "atrule" && declaration.parent.name === "theme") {
      values[declaration.prop.slice(8)] = declaration.value
    }
  })
  read(readFileSync(defaults, "utf8"), defaults)
  for (const file of files.filter(file => /\.css$/iu.test(file))) {
    const location = path.join(root, file)
    if (!lstatSync(location, { throwIfNoEntry: false })?.isFile()) continue
    const source = readFileSync(location, "utf8")
    if (source.includes("@theme")) read(source, file)
  }
  return values
}

export function buildVitrinaColorInventory(root = ROOT) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate", "--", ...ROOTS], {
    cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }).split("\0").filter(file => file && !EXCLUDED.test(file)).sort()
  const utilities = utilityPalette(root, files)
  const inventory = new Map()
  const categoryOrder = ["literal", "token", "utility", "native", "asset"]
  const unreadable = []
  let scanned = 0
  for (const file of files) {
    if (!SOURCE.test(file) && !ASSET.test(file)) continue
    try {
      const sourcePath = path.join(root, file)
      if (!lstatSync(sourcePath, { throwIfNoEntry: false })?.isFile()) {
        unreadable.push(file)
        continue
      }
      const entries = ASSET.test(file)
        ? [{ kind: "asset", value: file, line: 0, context: "", preview: "" }]
        : scanVitrinaColorSource(file, readFileSync(sourcePath, "utf8"), utilities)
      scanned++
      const locations = new Set()
      for (const { kind, value, line, context, preview } of entries) {
        const key = kind + ":" + value
        const location = JSON.stringify([key, line, context])
        if (locations.has(location)) continue
        locations.add(location)
        const entry = inventory.get(key) ?? { kind, value, preview, locations: [] }
        entry.locations.push({ path: file, line, context })
        inventory.set(key, entry)
      }
    } catch {
      unreadable.push(file)
    }
  }
  const entries = [...inventory.values()].sort((a, b) => categoryOrder.indexOf(a.kind) - categoryOrder.indexOf(b.kind) ||
    b.locations.length - a.locations.length || a.value.localeCompare(b.value))
  return { scanned, unreadable, entries }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(buildVitrinaColorInventory()))
}
