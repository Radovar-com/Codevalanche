// Ajutor comun pentru gardurile L14 (doar dezvoltare; nimic din aplicație nu-l importă): listare surse + parsare AST cu `typescript` din node_modules.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

export const ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..")
const require = createRequire(path.join(ROOT, "package.json"))
export const ts = require("typescript") as typeof import("typescript")
export type TsNode = import("typescript").Node
export type TsSourceFile = import("typescript").SourceFile

const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "dist", "out", "target", "coverage", "tests", "__tests__", "fixtures", "test-fixtures"])

export function listSources(tops: readonly string[], extensions: RegExp = /\.(ts|tsx|mts)$/): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name))
      } else if (extensions.test(entry.name) && !/\.d\.ts$/.test(entry.name) && !/\.(test|spec)\.[mc]?[tj]sx?$/.test(entry.name)) {
        out.push(path.join(dir, entry.name))
      }
    }
  }
  for (const top of tops) walk(path.join(ROOT, top))
  return out
}

export function parseSource(file: string, text: string = fs.readFileSync(file, "utf8")): TsSourceFile {
  const kind = /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
}

export function relativeKey(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/")
}

export function lineOf(source: TsSourceFile, node: TsNode): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}

export function enclosingFunctionNode(node: TsNode): { name: string; node: TsNode } | null {
  for (let current: TsNode | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return { name: current.name.text, node: current }
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && current.parent && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
      return { name: current.parent.name.text, node: current }
    }
    if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) && current.name) return { name: current.name.getText(), node: current }
  }
  return null
}

export function walkAst(node: TsNode, visit: (node: TsNode) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => walkAst(child, visit))
}

/** Compară o listă curentă cu un baseline JSON (ratchet): întoarce intrările noi și intrările rămase în baseline fără corespondent. */
export function diffAgainstBaseline(current: readonly string[], baselineFile: string): { added: string[]; stale: string[] } {
  const baseline = new Set<string>(JSON.parse(fs.readFileSync(baselineFile, "utf8")) as string[])
  const now = new Set(current)
  return {
    added: [...now].filter((key) => !baseline.has(key)).sort(),
    stale: [...baseline].filter((key) => !now.has(key)).sort(),
  }
}

export function writeBaseline(baselineFile: string, current: readonly string[]): void {
  fs.writeFileSync(baselineFile, `${JSON.stringify([...new Set(current)].sort(), null, 2)}\n`)
}
