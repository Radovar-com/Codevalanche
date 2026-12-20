import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { listSources, parseSource, relativeKey, ROOT, ts, walkAst } from "../_helpers/repair-r13/guards/_scan.mts"

/**
 * N2 (13 Oct 2026) — first public release: what a brand-new user's copy of the
 * app must not carry from its development.
 *
 *   1. The Studio chrome was handed five fabricated notifications (a "@fixture-owner"
 *      mention, "R10 Codevalanche Sample RO has been published", "US-101
 *      acceptance criteria…", dated January 2025). The generic header renders
 *      them behind a bell with an unread badge on every Studio route other than
 *      `/studio` itself — the Computer Use picture-in-picture window is one.
 *   2. Shipped source carried the owner's own folders as string data. The dev
 *      `?__ui=` catalog is fenced from rendering in production, but its data is
 *      a module constant, and the production chunk measured on 12 Oct 2026
 *      (`.next/static/chunks/…`) contained `C:\\Users\\fixture-owner\\…` verbatim.
 *   3. The root document described another product ("Managing releases,
 *      stories, components, demos and more").
 */

test("a fresh install's Studio chrome is handed no fabricated notifications", async () => {
  const { codevalancheShellNotifications } = await import("../../lib/codevalanche/shellNotifications.ts")
  assert.deepEqual(
    codevalancheShellNotifications,
    [],
    "there is no notification source yet; demo records would show as unread mail from strangers",
  )
})

const OWNER_PATH = /\bUsers[\\/]+fixture-owner\b|Desktop[\\/]+SampleApp[\\/]+Creator\b/iu

export function findOwnerPathLiterals(file: string, text: string): string[] {
  const source = parseSource(file, text)
  const hits: string[] = []
  walkAst(source, (node) => {
    const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      ? node.text
      : ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
        ? node.text
        : null
    if (literal !== null && OWNER_PATH.test(literal)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      hits.push(`${relativeKey(file)}:${line}`)
    }
  })
  return hits
}

test("CONTROL: the owner-path scan reads string data, not comments", () => {
  assert.deepEqual(findOwnerPathLiterals("x.ts", 'const cwd = "C:\\\\Users\\\\fixture-owner\\\\Desktop\\\\SampleApp\\\\Creator"'), ["x.ts:1"])
  assert.deepEqual(findOwnerPathLiterals("x.ts", "const p = `C:/Users/fixture-owner/${name}`"), ["x.ts:1"])
  assert.deepEqual(findOwnerPathLiterals("x.ts", "// so `C:\\Users\\fixture-owner-old` cannot pass as inside `C:\\Users\\fixture-owner`\nconst ok = 1"), [])
  assert.deepEqual(findOwnerPathLiterals("x.ts", 'const cwd = "C:\\\\Users\\\\you\\\\Projects\\\\billing"'), [])
})

test("no shipped source carries the owner's own folders as string data", () => {
  const hits = listSources(["app", "components", "hooks", "lib"], /\.(ts|tsx|mts)$/u)
    .flatMap((file) => findOwnerPathLiterals(file, fs.readFileSync(file, "utf8")))
  assert.deepEqual(hits, [], `${hits.length} literal(s) name the reference system:\n  ${hits.join("\n  ")}`)
})

test("the root document describes Codevalanche, not the product it was forked from", () => {
  const file = path.join(ROOT, "app", "layout.tsx")
  const source = parseSource(file)
  let description: string | null = null
  walkAst(source, (node) => {
    if (
      ts.isPropertyAssignment(node)
      && node.name.getText(source) === "description"
      && ts.isVariableDeclaration(node.parent.parent)
      && node.parent.parent.name.getText(source) === "metadata"
    ) {
      description = node.initializer.getText(source)
    }
  })
  assert.ok(description, "app/layout.tsx no longer declares metadata.description")
  assert.doesNotMatch(description!, /releases|stories|components|demos/iu)
  assert.match(description!, /coding|harness|agent/iu)
})
