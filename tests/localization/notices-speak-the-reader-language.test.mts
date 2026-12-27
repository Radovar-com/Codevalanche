import { textKeys } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import ts from "typescript"
import { CODEVALANCHE_VOICE_MODEL_VARIANTS } from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { localizeCodevalancheVoiceVariant } from "../../lib/localization/codevalancheVoiceVariantCopy.ts"
import { STUDIO_COVER_PRESETS, STUDIO_PRO_ASCII_VARIANTS } from "../../app/studio/_components/codevalancheStudioVisualAppearance.ts"
import { resolveCodevalanchePreviewAnnotationEligibility } from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
const CODEVALANCHE_STUDIO_NOTICE_LOCALE_KEYS = textKeys("studio.notice.")

const ROOT = path.resolve(import.meta.dirname, "../..")
const SETTER = /^(?:set\w*(?:Notice|Error|ErrorMessage|Feedback)|onToast|showToast)$/u
/** Pages only developers open; an installed build does not serve them. */
const DEVELOPER_ONLY = /UiStateOverride|SteerUiCases|[\\/]vitrina[\\/]/u
const SENTENCE = /^\p{Lu}[\p{L}\p{N}'’]*(?:[ ,:;()'’.-]+[\p{L}\p{N}…]+){1,}/u

/** Every English sentence handed straight to a function that shows it. */
function rawSentences(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const constants = new Map<string, ts.Expression>()
  const found: string[] = []
  const words = (node: ts.Expression): void => {
    if (ts.isStringLiteralLike(node)) {
      if (SENTENCE.test(node.text)) found.push(`${file}: ${node.text}`)
    } else if (ts.isTemplateExpression(node)) {
      const text = node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join("")
      if (/\p{L}{3,} \p{L}{2,}|\p{L}{3,}: /u.test(text)) found.push(`${file}: ${text}`)
    } else if (ts.isConditionalExpression(node)) {
      words(node.whenTrue); words(node.whenFalse)
    } else if (ts.isBinaryExpression(node)) {
      words(node.left); words(node.right)
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      words(node.expression)
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property) && property.name.getText(tree) === "message") words(property.initializer)
      }
    } else if (ts.isIdentifier(node)) {
      const value = constants.get(node.text)
      if (value) { constants.delete(node.text); words(value) }
    }
  }
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer)
    ts.forEachChild(node, collect)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(tree)
      if (SETTER.test(name)) node.arguments.forEach(words)
    }
    ts.forEachChild(node, visit)
  }
  collect(tree)
  visit(tree)
  return found
}

test("no notice, error or toast is written in English beside the code that shows it", () => {
  const folder = path.join(ROOT, "app", "studio")
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/u.test(file) && !DEVELOPER_ONLY.test(`/${file}`))
  assert.ok(files.length > 500, `only ${files.length} files were read`)
  assert.deepEqual(files.flatMap((file) => rawSentences(file, readFileSync(path.join(folder, file), "utf8"))), [])
})

test("the scan sees the shapes that slipped past the untranslated-text gate", () => {
  const seen = (source: string) => rawSentences("a.ts", source).length
  assert.equal(seen("input.setBrowserNotice(`Popup refused: ${url}`)"), 1)
  assert.equal(seen("const M = 'The old turn could not be removed.'; input.onToast({ kind: 'error', message: M })"), 1)
  assert.equal(seen("const message = `You can attach up to ${N} files.`; setAttachmentFeedback(message)"), 1)
  assert.equal(seen("setError(studioT('studio.notice.browser.popupRefused', { url }))"), 0)
  assert.equal(seen("setError({ code: 'status_stale', message: studioT(KEY) })"), 0)
})

test("every cover and every reason Annotate is off has its words in the bundles", () => {
  const keys = new Set<string>(CODEVALANCHE_STUDIO_NOTICE_LOCALE_KEYS)
  for (const { id } of [...STUDIO_COVER_PRESETS, ...STUDIO_PRO_ASCII_VARIANTS]) {
    assert.ok(keys.has(`studio.notice.cover.${id}`), id)
  }
  const base = { browserUrl: "", inspectorEnabled: true, previewSession: null }
  const blocked = [
    resolveCodevalanchePreviewAnnotationEligibility({ ...base, inspectorEnabled: false }),
    resolveCodevalanchePreviewAnnotationEligibility({ ...base, activeTab: null }),
    resolveCodevalanchePreviewAnnotationEligibility({ ...base, activeTab: { kind: "web", id: "t1", url: "https://example.com/" } }),
    resolveCodevalanchePreviewAnnotationEligibility(base),
  ].map((result) => result.eligible ? "eligible" : result.reasonKey)
  assert.deepEqual(blocked, [
    "studio.notice.annotate.turnedOff",
    "studio.notice.annotate.openPage",
    "studio.notice.annotate.needsDesktop",
    "studio.notice.annotate.startPreview",
  ])
  for (const key of blocked) assert.ok(keys.has(key), key)
})

test("the speech engine names come from the bundles, not from the English catalog", () => {
  for (const variant of CODEVALANCHE_VOICE_MODEL_VARIANTS) {
    const shown = localizeCodevalancheVoiceVariant(variant)
    assert.equal(shown.label, variant.label)
    assert.equal(shown.languageNotes, variant.languageNotes)
    assert.equal(shown.sha256, variant.sha256)
  }
})
