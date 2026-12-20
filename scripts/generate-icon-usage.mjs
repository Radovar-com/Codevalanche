import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { listFiles, REPO_ROOT } from "./ui-guard.mjs"

const output = path.join(REPO_ROOT, "app/studio/vitrina/_components/icon-usage.generated.json")
const definitions = readFileSync(path.join(REPO_ROOT, "components/ui/icons/definitions.tsx"), "utf8")
const registered = new Set([...definitions.matchAll(/^export const (\w+) =/gmu)].map(match => match[1]))
const usages = new Map()
for (const file of listFiles()) {
  if (!/\.[cm]?[jt]sx?$/u.test(file) || file.startsWith("components/ui/icons/") || file.startsWith("app/studio/vitrina/")) continue
  const body = readFileSync(path.join(REPO_ROOT, file), "utf8")
  if (!body.includes("@/components/ui/icons")) continue
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true)
  const imported = new Map()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== "@/components/ui/icons") continue
    const bindings = statement.importClause?.namedBindings
    if (statement.importClause?.isTypeOnly || !bindings || !ts.isNamedImports(bindings)) continue
    for (const item of bindings.elements) {
      if (item.isTypeOnly) continue
      imported.set(item.name.text, (item.propertyName ?? item.name).text)
    }
  }
  function record(name) {
    if (!registered.has(name)) return
    if (!usages.has(name)) usages.set(name, new Set())
    usages.get(name).add(file)
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isImportTypeNode(node)) return
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (imported.get(node.tagName.getText(source)) === "AppIcon") {
        const name = node.attributes.properties.find(attr => ts.isJsxAttribute(attr) && attr.name.getText(source) === "name")?.initializer
        const value = name && ts.isJsxExpression(name) ? name.expression : name
        if (value && ts.isStringLiteralLike(value)) record(value.text)
      }
    }
    if (ts.isPropertyAccessExpression(node) && imported.get(node.expression.getText(source)) === "ICON_REGISTRY") record(node.name.text)
    if (ts.isElementAccessExpression(node) && imported.get(node.expression.getText(source)) === "ICON_REGISTRY" && ts.isStringLiteralLike(node.argumentExpression)) record(node.argumentExpression.text)
    if (ts.isIdentifier(node)) {
      const name = imported.get(node.text)
      if (name && name !== "AppIcon" && name !== "ICON_REGISTRY") record(name)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}
const content = JSON.stringify(Object.fromEntries([...usages].sort(([a], [b]) => a.localeCompare(b)).map(([name, files]) => [name, [...files].sort()])), null, 2) + "\n"
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8").replace(/\r\n/gu, "\n") !== content) {
    console.error("Icon usage changed. Run npm run icons:usage.")
    process.exitCode = 1
  }
} else {
  writeFileSync(output, content)
}
