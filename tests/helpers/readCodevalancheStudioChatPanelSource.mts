import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

/** Inline a real presentational return and its actual caller props for source guards. */
function expandSharedView(source: string, leaf: string, name: string): string {
  const parsed = ts.createSourceFile("caller.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const implementation = ts.createSourceFile("leaf.tsx", leaf, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = implementation.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name) as ts.FunctionDeclaration | undefined
  // 28 Nov 2026: a view that returns `( <A>…</A> )` is the same view; since 26 Nov the transcript
  // surface is written that way and every reader of this helper failed on it.
  let returned = declaration?.body?.statements.find(ts.isReturnStatement)?.expression
  while (returned && ts.isParenthesizedExpression(returned)) returned = returned.expression
  if (!returned || !ts.isJsxElement(returned) && !ts.isJsxSelfClosingElement(returned)) throw new Error(name + " return source seam moved")
  const binding = declaration!.parameters[0]!.name
  const ownProps = ts.isObjectBindingPattern(binding) ? binding.elements.filter(element => !element.dotDotDotToken).map(element => (element.propertyName ?? element.name).getText(implementation)) : []
  const calls: ts.JsxElement[] = []
  const visit = (node: ts.Node) => { if (ts.isJsxElement(node) && node.openingElement.tagName.getText(parsed) === name) calls.push(node); ts.forEachChild(node, visit) }
  visit(parsed)
  if (calls.length !== 1) throw new Error(name + " must have one actual native call site")
  const call = calls[0]!, attributes = call.openingElement.attributes.properties
  const children = source.slice(call.openingElement.end, call.closingElement.getStart(parsed))
  const values = new Map(attributes.filter(ts.isJsxAttribute).map(attribute => [attribute.name.getText(parsed), !attribute.initializer ? "true"
    : ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression?.getText(parsed) ?? "undefined" : attribute.initializer.getText(parsed)]))
  let body = returned.getText(implementation)
  // A self-closing form forwards children through ...props in the real renderer.
  if (ts.isJsxSelfClosingElement(returned)) body = body.slice(0, -2) + ">__NATIVE_CALL_CHILDREN__</" + returned.tagName.getText(implementation) + ">"
  else body = body.replace(ts.isIdentifier(binding) ? "{input.children}" : "{children}", "__NATIVE_CALL_CHILDREN__")
  if (ts.isIdentifier(binding)) {
    const input = binding.text
    body = body.replace(new RegExp("\\b" + input + "\\.(\\w+)", "g"), (_match, property: string) => values.get(property) ?? "undefined")
  } else {
    for (const property of ownProps.filter(property => property !== "children")) {
      if (values.get(property) !== property) throw new Error(name + " native prop binding source seam moved: " + property)
    }
    const forwarded = attributes.filter(attribute => !ts.isJsxAttribute(attribute) || !ownProps.includes(attribute.name.getText(parsed))).map(attribute => attribute.getText(parsed)).join("\n")
    body = body.replace("{...props}", () => forwarded)
  }
  body = body.replace("__NATIVE_CALL_CHILDREN__", () => children)
  return source.slice(0, call.getStart(parsed)) + body + source.slice(call.end)
}

/** Expand the extracted views at their ChatPanel call sites for source readers. */
export function readCodevalancheStudioChatPanelSource(): string {
  const dir = path.join(process.cwd(), "app/studio/_components")
  const read = (name: string) => readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n")
  const panel = read("CodevalancheStudioChatPanel.tsx")
  const messageView = read("CodevalancheStudioChatMessageView.tsx")
  const surface = read("CodevalancheStudioComposerSurface.tsx")
  const transcript = expandSharedView(read("CodevalancheStudioChatTranscriptView.tsx"), messageView, "CodevalancheStudioTranscriptSurface")
  const composer = expandSharedView(expandSharedView(read("CodevalancheStudioChatComposerView.tsx"), surface, "CodevalancheStudioComposerForm"), surface, "CodevalancheStudioComposerSurface")
  const editorWrapper = read("CodevalancheStudioComposerEditorRow.tsx")
  // The Studio row is the shared view re-exported, or (Astra 93) a thin wrapper that renders it with the prediction context.
  if (!/export \{ CodevalancheStudioComposerEditorRow \} from "\.\/CodevalancheStudioComposerEditorRowView"/.test(editorWrapper)
    && !/import \{ CodevalancheStudioComposerEditorRow as CodevalancheStudioComposerEditorRowView \} from "\.\/CodevalancheStudioComposerEditorRowView"[\s\S]*<CodevalancheStudioComposerEditorRowView \{\.\.\.props\}/.test(editorWrapper)) {
    throw new Error("Studio composer editor native re-export seam moved")
  }
  const editor = read("CodevalancheStudioComposerEditorRowView.tsx")
  const textarea = read("CodevalancheStudioComposerTextarea.tsx")
  const boot = read("useCodevalancheStudioComposerBootMilestones.ts")
  const referenceActions = read("codevalancheStudioComposerReferenceActions.ts")
  const submitActions = read("useCodevalancheStudioComposerSubmitActions.ts")
  const shared = read("codevalancheStudioChatPanelShared.ts")
  const panelStart = panel.indexOf("        <CodevalancheStudioChatTranscriptView")
  const panelEnd = panel.indexOf("        }} />", panelStart) + "        }} />".length
  const transcriptDeclaration = transcript.indexOf("export const CodevalancheStudioChatTranscriptView = memo(")
  const transcriptReturn = transcript.indexOf("  return (\n", transcriptDeclaration)
  const viewStart = transcriptReturn + "  return (\n".length
  const viewEnd = transcript.lastIndexOf("\n  )\n})")
  if (panelStart < 0 || panelEnd < panelStart || transcriptDeclaration < 0 || transcriptReturn < transcriptDeclaration || viewEnd < viewStart) {
    throw new Error("Studio ChatPanel transcript source seam moved")
  }
  const withTranscript = panel.slice(0, panelStart) + transcript.slice(viewStart, viewEnd) + panel.slice(panelEnd)
  const composerStart = withTranscript.indexOf("        <CodevalancheStudioChatComposerView")
  const composerEnd = withTranscript.indexOf("        }} />", composerStart) + "        }} />".length
  const composerViewStart = composer.indexOf("  return (\n    <>\n", composer.indexOf("export function CodevalancheStudioChatComposerView")) + "  return (\n    <>\n".length
  const composerViewEnd = composer.lastIndexOf("\n    </>\n  )\n}")
  if (composerStart < 0 || composerEnd < composerStart || composerViewStart < 0 || composerViewEnd < composerViewStart) {
    throw new Error("Studio composer view source seam moved")
  }
  const withComposer = withTranscript.slice(0, composerStart) + composer.slice(composerViewStart, composerViewEnd) + withTranscript.slice(composerEnd)
  const editorStart = withComposer.indexOf("            <CodevalancheStudioComposerEditorRow")
  const editorEnd = withComposer.indexOf("            }} />", editorStart) + "            }} />".length
  const editorViewStart = editor.indexOf("  return (\n", editor.indexOf("export function CodevalancheStudioComposerEditorRow")) + "  return (\n".length
  const editorViewEnd = editor.lastIndexOf("\n  )\n}")
  if (editorStart < 0 || editorEnd < editorStart || editorViewStart < 0 || editorViewEnd < editorViewStart) {
    throw new Error("Studio composer editor source seam moved")
  }
  const withEditor = withComposer.slice(0, editorStart) + editor.slice(editorViewStart, editorViewEnd) + withComposer.slice(editorEnd)
  const textareaStart = withEditor.indexOf("            <CodevalancheStudioComposerTextarea")
  const textareaEnd = withEditor.indexOf("            />", textareaStart) + "            />".length
  const textareaViewStart = textarea.indexOf("    <Textarea\n", textarea.indexOf("export const CodevalancheStudioComposerTextarea"))
  const textareaViewEnd = textarea.indexOf("    />", textareaViewStart) + "    />".length
  if (textareaStart < 0 || textareaEnd < textareaStart || textareaViewStart < 0 || textareaViewEnd < textareaViewStart) {
    throw new Error("Studio composer textarea source seam moved")
  }
  return shared + "\n" + withEditor.slice(0, textareaStart) + textarea.slice(textareaViewStart, textareaViewEnd)
    + withEditor.slice(textareaEnd) + "\n" + withEditor.slice(textareaStart, textareaEnd)
    + "\n" + transcript.slice(0, transcriptDeclaration)
    + "\n" + composer.slice(0, composer.indexOf("export function CodevalancheStudioChatComposerView"))
    + "\n" + editor.slice(0, editor.indexOf("export function CodevalancheStudioComposerEditorRow"))
    + "\n" + editorWrapper + "\n" + surface.slice(0, surface.indexOf("export function CodevalancheStudioComposerForm"))
    + "\n" + textarea.slice(0, textarea.indexOf("export const CodevalancheStudioComposerTextarea"))
    + "\n" + boot + "\n" + referenceActions + "\n" + submitActions
}
