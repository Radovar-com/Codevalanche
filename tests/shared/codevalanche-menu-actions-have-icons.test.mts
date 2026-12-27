/**
 * Every ACTION in a menu carries an icon (owner, 26 Dec 2026: "Export conversation"
 * and "Export as Markdown" stood without one, out of line with the rows around them).
 *
 * Read from the source: a menu row whose content is only text fails here. Rows that
 * are a CHOICE from a list of the same kind (an editor, a version, a notice)
 * and the window's File/Edit/View text menus are named below, with the reason.
 */
import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const ROWS = new Set(["DropdownMenuItem", "DropdownMenuSubTrigger", "ContextMenu.Item", "ContextMenu.SubTrigger"])

/** file name -> the row texts that may stand without an icon there. */
const CHOICES: Record<string, readonly string[]> = {
  // The window's own text menus (File, Edit, View, ...), all of them without icons, as on every desktop.
  "CodevalancheStudioDesktopTitleBar.tsx": ["*"],
  // A list of installed editors, by name.
  "CodevalancheStudioOpenInEditorMenu.tsx": ["editor.name", "studio.files.openInEditorNamed"],
  // A saved version of the board, by number.
  "CodevalancheStudioBoard.tsx": ["studio.core.aboutVersion"],
  // Notices, files and models, each named by its own text.
  "CodevalancheStudioCoordinatorAwayLine.tsx": ["say(part)"],
  "CodevalancheStudioResultComparison.tsx": ["row.path"],
  "host-load.tsx": ["option.label"],
}

/** An icon is any drawn element that is not a plain text wrapper; a component passed as children counts as drawn. */
function drawsIcon(node: ts.Node): boolean {
  let found = false
  const visit = (child: ts.Node) => {
    if (found) return
    if (ts.isJsxOpeningElement(child) || ts.isJsxSelfClosingElement(child)) {
      const tag = child.tagName.getText()
      if (/^[A-Z]/u.test(tag) || tag.includes(".") || tag === "svg" || tag === "img") { found = true; return }
      if (child.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText() === "aria-hidden")) { found = true; return }
    }
    // `{content}`, `{icon}`, `{sizeIcons[key]}`: built above the row, and read there.
    if (ts.isJsxExpression(child) && child.expression && /^(?:content|\w*icons?(?:\[\w+\])?)$/iu.test(child.expression.getText())) { found = true; return }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function rowsWithoutIcon(file: string, body: string): string[] {
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const allowed = CHOICES[file.replaceAll("\\", "/").split("/").at(-1)!] ?? []
  const missing: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && ROWS.has(node.openingElement.tagName.getText())) {
      const content = node.children.map(child => child.getText()).join("").trim()
      if (content && content !== "{children}" && !allowed.some(words => words === "*" || content.includes(words))
        && !node.children.some(drawsIcon)) {
        missing.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${content.replace(/\s+/gu, " ").slice(0, 90)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return missing
}

test("every action in the app's menus has an icon", () => {
  const files = globSync(["app/**/*.tsx", "components/**/*.tsx"]).filter(file => !file.replaceAll("\\", "/").includes("/vitrina/"))
  assert.ok(files.length > 100, "the scan found the app's sources")
  assert.deepEqual(files.flatMap(file => rowsWithoutIcon(file, readFileSync(file, "utf8"))), [])
})

test("the scan sees a text-only row, and accepts one with an icon", () => {
  assert.equal(rowsWithoutIcon("x.tsx", `const a = <DropdownMenuItem>{t("export")}</DropdownMenuItem>`).length, 1)
  assert.equal(rowsWithoutIcon("x.tsx", `const a = <ContextMenu.Item><span>{t("export")}</span></ContextMenu.Item>`).length, 1)
  assert.equal(rowsWithoutIcon("x.tsx", `const a = <ContextMenu.Item><Download />{t("export")}</ContextMenu.Item>`).length, 0)
})
