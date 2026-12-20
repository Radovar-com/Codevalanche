import { createHash } from "node:crypto"
import ts from "typescript"
import { posix as path } from "node:path"
import { APPROVED_GRAPHICS } from "./ui-icon-graphics.mjs"

export const ICON_RULES = {
  "direct-icon-import": "use @/components/ui/icons as the only icon library entry point",
  "raw-ui-svg": "put UI icon geometry in components/ui/icons and list it in Vitrina",
}
const ICON_VENDOR = /^(?:lucide(?:-react|-static)?|react-icons|@fluentui\/react-icons|@primer\/octicons-react|@phosphor-icons\/[^/]+|@tabler\/icons[^/]*|@radix-ui\/react-icons|@heroicons\/[^/]+|@fortawesome\/[^/]+|@mui\/icons-material|@iconify\/[^/]+|simple-icons|remixicon)(?:\/|$)/u
const CANDIDATE = /\bsvg\b|icons\/|lucide|react-icons|phosphor-icons|tabler|heroicons|fortawesome|icons-material|iconify|simple-icons|remixicon/iu
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || /^(?:require(?:\.resolve)?|(?:module\.)require)$/u.test(node.expression.getText()))) return node.arguments[0]
}

function isInlineSvg(node, factories) {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText() === "svg"
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText() === "svg"
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
    if (/^\s*<svg\b/iu.test(node.text)) return true
    const data = /^\s*(?:url\(\s*["']?)?data:image\/svg\+xml(?:;[^,]*)?,([^]*?)$/iu.exec(node.text)
    return Boolean(data && (data[1].trim() || ts.isTemplateHead(node)))
  }
  if (ts.isCallExpression(node)) return node.arguments.some(arg => ts.isStringLiteralLike(arg) && arg.text === "svg")
    && (factories.has(node.expression.getText()) || /(?:^|\.)(?:createElement(?:NS)?|jsx|jsxs|jsxDEV)$/u.test(node.expression.getText()))
  return false
}

export function iconGraphics(source, file, onImport = () => {}) {
  // Escaped module specifiers still reach the syntax parser.
  if (!CANDIDATE.test(source) && !/\\[ux][\da-f]/iu.test(source)) return []
  if (file.endsWith(".css")) return [...source.matchAll(/url\(\s*["']?data:image\/svg\+xml[^\r\n]*?\)/giu)].map(match => hash(match[0]))
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const drawings = []
  const factories = new Set()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) || !/^react(?:\/jsx(?:-dev)?-runtime)?$/u.test(statement.moduleSpecifier.text)) continue
    const names = statement.importClause?.namedBindings
    if (!names || !ts.isNamedImports(names)) continue
    for (const item of names.elements) {
      if (/^(?:createElement|jsx|jsxs|jsxDEV)$/u.test((item.propertyName ?? item.name).text)) factories.add(item.name.text)
    }
  }
  function visit(node) {
    const specifier = moduleSpecifier(node)
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const module = specifier.text.replace(/^.*\/node_modules\//u, "")
      const resolved = module.startsWith(".") ? path.join(path.dirname(file), module) : module
      const privateImport = /(?:^|\/)components\/ui\/icons\/(?!project-icon-data\.ts$)[^/]/u.test(resolved)
      if (ICON_VENDOR.test(module) || privateImport) onImport()
    }
    if (isInlineSvg(node, factories)) {
      const normalized = printer.printNode(ts.EmitHint.Unspecified, node, parsed)
      drawings.push(hash(normalized))
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return drawings
}

const hash = body => createHash("sha256").update(body).digest("hex")

export function countIconBoundary(source, file) {
  if (file.startsWith("components/ui/icons/")) return {}
  let direct = 0
  const approved = new Map()
  for (const fingerprint of APPROVED_GRAPHICS[file]?.fingerprints ?? []) {
    approved.set(fingerprint, (approved.get(fingerprint) ?? 0) + 1)
  }
  let raw = 0
  for (const fingerprint of iconGraphics(source, file, () => { direct += 1 })) {
    const remaining = approved.get(fingerprint) ?? 0
    if (remaining) approved.set(fingerprint, remaining - 1)
    else raw += 1
  }
  return {
    ...(direct ? { "direct-icon-import": direct } : {}),
    ...(raw ? { "raw-ui-svg": raw } : {}),
  }
}
