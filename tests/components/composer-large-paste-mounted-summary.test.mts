import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test, { mock } from "node:test"
import { build } from "esbuild"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { loadCodevalancheLocaleBundle } = await import("../../lib/localization/codevalancheLocaleBundleRegistry.ts")
const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
await loadCodevalancheLocaleBundle("ro")
const romanian = createCodevalancheTranslator("ro")
const localization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
mock.module(new URL("../../lib/localization/codevalancheStudioLocalization.ts", import.meta.url).href, {
  namedExports: {
    ...localization,
    readCodevalancheStudioFormattingLocale: () => "ro-RO",
    translateCodevalancheStudio: (key: string, values?: Readonly<Record<string, string | number>>) => romanian.t(key, values),
  },
})
const { formatStudioComposerPasteCardSummary, resolveStudioComposerPasteCardTitle, resolveStudioComposerPastedAttachmentInlineText } = await import("../../app/studio/_components/codevalancheStudioComposerPasteModel.ts")

const require = createRequire(import.meta.url)
const icons = await build({
  entryPoints: [path.resolve(import.meta.dirname, "../../components/ui/icons/definitions.tsx")],
  bundle: true,
  format: "cjs",
  jsx: "automatic",
  packages: "external",
  platform: "node",
  write: false,
})
const loadedIcons = { exports: {} as Record<string, unknown> }
new Function("require", "module", "exports", icons.outputFiles[0]!.text)(require, loadedIcons, loadedIcons.exports)

const componentPath = path.resolve(import.meta.dirname, "../../app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx")
const compiled = ts.transpileModule(readFileSync(componentPath, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: componentPath,
}).outputText
const loaded = { exports: {} as Record<string, unknown> }
new Function("require", "module", "exports", compiled)((specifier: string) => {
  if (specifier === "react" || specifier === "react/jsx-runtime" || specifier === "lucide-react") return require(specifier)
  // Menu-only dependencies must never render in the attachment card.
  if (["./CodevalancheConnectedBrowser", "./CodevalancheStudioComposerPluginPicker", "./CodevalancheStudioPaneMix", "./ComposerImageDrawing", "./ProjectActions", "@/lib/localization/codevalancheSettingsLocalization.ts"].includes(specifier)) return {}
  if (specifier.includes("codevalancheStudioLocalization")) return { translateCodevalancheStudio: (key: string) => key }
  if (specifier.includes("codevalancheStudioComposerPasteModel")) return { formatStudioComposerPasteCardSummary, resolveStudioComposerPasteCardTitle, resolveStudioComposerPastedAttachmentInlineText }
  if (specifier.includes("codevalancheStudioChatTimelineFormat")) return { formatAttachmentSize: (bytes: number) => `${bytes} B` }
  if (specifier.includes("inline-chip-styles")) return { INLINE_CHIP_ICON_CLASS: "", INLINE_CHIP_ICON_GAP_CLASS: "", INLINE_CHIP_STRIP_CLASS: "" }
  if (specifier.includes("status-tone-styles")) return { STATUS_TONE_BORDER_BG_TEXT: { warning: "" } }
  if (specifier.includes("codevalancheStudioComposerReferenceModel")) return { formatStudioComposerReferenceChipLabel: () => "" }
  if (specifier.includes("InlineChip")) return { InlineChip: ({ label, title, children }: { label: string; title?: string; children?: unknown }) => createElement("span", { title }, label, children as never) }
  if (specifier.endsWith("/screen-states")) return { BusyIndicator: () => null }
  if (specifier.includes("Spinner") || specifier.includes("SkillsPicker")) return { Spinner: () => null, CodevalancheStudioSkillsPicker: () => null }
  if (specifier.includes("components/ui/button")) return { Button: ({ children, ...props }: { children?: unknown }) => createElement("button", props, children as never) }
  if (specifier.includes("components/ui/input")) return { Input: () => null }
  if (specifier.includes("components/ui/dropdown-menu")) return Object.fromEntries(["DropdownMenu", "DropdownMenuContent", "DropdownMenuItem", "DropdownMenuSeparator", "DropdownMenuTrigger"].map((name) => [name, () => null]))
  if (specifier.includes("codevalancheStudioGoalObjectiveModel")) return { resolveCodevalancheStudioGoalMenuLabelKey: () => "" }
  // The shared UI library (main, 3 Oct) wraps the add-files trigger in a tooltip.
  if (specifier.includes("components/ui/tooltip")) return { SimpleTooltip: ({ children }: { children?: unknown }) => children as never }
  // Astra 77: attachment feedback sits in the shared transient panel.
  if (specifier.includes("components/ui/transient-panel")) return { TransientPanel: ({ children }: { children?: unknown }) => children as never }
  // 28 Nov 2026: a refused attachment says why in the reader's language; here the reason passes through as given.
  if (specifier.includes("codevalancheLocalizedFailure")) return { localizeCodevalancheFailureReason: (reason: string | null | undefined) => reason ?? null }
  if (specifier === "@/lib/contracts/mix/names.ts") return { mixName: "Mix" }
  if (specifier === "@/components/ui/icons") return loadedIcons.exports
  if (specifier.includes("ComposerImageDrawing")) return { ComposerImageDrawing: () => null }
  throw new Error(`Unmocked component dependency: ${specifier}`)
}, loaded, loaded.exports)

const Pending = loaded.exports.CodevalancheStudioChatPendingAttachments as never
function render(attachment: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(Pending, {
    attachments: [attachment], attachmentFeedback: null, isRunningAgent: false,
    onPreviewAttachment: () => {}, onRemoveAttachment: () => {}, onDismissAttachmentFeedback: () => {},
    ...extra,
  } as never))
}
/** The text a reader SEES: markup without its attributes (a tooltip is not a visible line). */
function visibleText(html: string) {
  return html.split(/<[^>]*>/u).join(" ").replace(/\s+/gu, " ").trim()
}

const PASTE = {
  localId: "p1", fileName: "pasted-context-20260927-120000.txt", mimeType: "text/plain",
  sizeBytes: 12000, kind: "document", previewUrl: null, status: "ready", error: null,
  previewText: "\n  Raport   de sesiune: pașii de reproducere\nși restul",
  largePaste: { charCount: 6000, lineCount: 1, byteCount: 12000 },
}

test("a 6000-character paste keeps its exact Romanian count in the card's description, not as a visible line", () => {
  const html = render(PASTE)
  assert.match(html, /title="[^"]*6\.000 de caractere/u, "the count stays in the chip description")
  assert.doesNotMatch(html, /12\.000 de caractere/u, "UTF-8 bytes must not replace character count")
  // Owner, 17 Oct 2026: no "10,110 chars - 267 lines - 10.1 kB" line on the card.
  assert.doesNotMatch(visibleText(html), /caractere|linie|linii|kB/u)
  assert.match(html, /pasted-context-20260927-120000\.txt/u, "the file name stays in the description")
})

test("the paste card: file icon, first words on one truncated line, scaled width capped to its container", () => {
  const html = render(PASTE, { onShowAttachmentInTextField: () => {} })
  const card = html.match(/<div[^>]*data-testid="studio-composer-pasted-text-card"[^>]*>/u)?.[0] ?? ""
  assert.ok(card, "the pasted text renders as its own card")
  // The shared radius token, not a one-off pixel value (ui-scales ratchet, 20 Oct 2026).
  assert.match(card, /rounded-\[var\(--ui-radius-md\)\]/u)
  assert.doesNotMatch(card, /rounded-full/u, "a card, not a pill")
  assert.match(card, /w-\[calc\(var\(--cv-u\)\*260\)\]/u)
  assert.match(card, /max-w-full/u)
  assert.match(html, /<svg[^>]*lucide-file-text/u, "a file icon")
  const title = html.match(/<span data-testid="studio-composer-pasted-text-title" class="([^"]*)">([^<]*)<\/span>/u)
  assert.ok(title)
  assert.match(title![1]!, /\btruncate\b/u)
  assert.equal(title![2], "Raport de sesiune: pașii de reproducere și restul", "the paste's first words, whitespace collapsed")
  assert.match(html, /data-testid="studio-composer-pasted-text-show-in-field"[^>]*>[\s\S]*studio\.composer\.pastedText\.showInTextField/u)
  assert.match(html, /data-testid="studio-composer-attachment-remove"[^>]*aria-label="studio\.composer\.attachmentRemove"/u)
})

test("a partial paste needs a stored id, a complete paste can be restored while uploading", () => {
  const button = /data-testid="studio-composer-pasted-text-show-in-field"[^>]*disabled=""/u
  const actions = { onShowAttachmentInTextField: () => {} }
  assert.match(render({ ...PASTE, status: "uploading" }, actions), button)
  assert.doesNotMatch(render({ ...PASTE, id: "stored" }, actions), button)
  assert.doesNotMatch(render({ ...PASTE, status: "uploading", previewText: "a".repeat(6000) }, actions), button)
})

test("the paste card offers no conversion where the draft cannot be edited", () => {
  assert.doesNotMatch(render(PASTE), /studio-composer-pasted-text-show-in-field/u)
  assert.match(render(PASTE, { onShowAttachmentInTextField: () => {}, showInTextFieldDisabled: true }), /data-testid="studio-composer-pasted-text-show-in-field"[^>]*disabled=""/u)
})

test("an ordinary text file remains an ordinary attachment without a paste count", () => {
  const html = render({
    localId: "f1", fileName: "notes.txt", mimeType: "text/plain", sizeBytes: 6000,
    kind: "document", previewUrl: null, status: "ready", error: null,
  })
  assert.doesNotMatch(html, /caractere/u)
  assert.match(html, /notes\.txt/u)
})
