"use client"

import { useEffect, useRef } from "react"
import { Annotation, Compartment, EditorState, Transaction } from "@codemirror/state"
import { crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, rectangularSelection } from "@codemirror/view"
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, StreamLanguage, syntaxHighlighting } from "@codemirror/language"
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete"
import { gotoLine, highlightSelectionMatches, search, searchKeymap } from "@codemirror/search"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { markdown } from "@codemirror/lang-markdown"
import { python } from "@codemirror/lang-python"
import { rust } from "@codemirror/lang-rust"
import { go } from "@codemirror/lang-go"
import { yaml } from "@codemirror/lang-yaml"
import { toml } from "@codemirror/legacy-modes/mode/toml"
import { shell } from "@codemirror/legacy-modes/mode/shell"

import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { STUDIO_CODE_EDITOR_PHRASE_KEYS } from "./codevalancheStudioCodeEditorPhrases"
import { codevalancheStudioCodeHighlighting } from "./codevalancheStudioCodeEditorHighlighting"

export type StudioCodeEditorInput = {
  path: string
  value: string
  ariaLabel: string
  onChange: (content: string) => void
  onSave: () => void
  canSave: boolean
  reveal: { lineNumber: number; nonce: number } | null
}

function languageForPath(path: string) {
  switch (path.split(".").pop()?.toLowerCase()) {
    case "ts": case "mts": case "cts": return javascript({ typescript: true })
    case "tsx": return javascript({ typescript: true, jsx: true })
    case "js": case "mjs": case "cjs": case "jsx": return javascript({ jsx: true })
    case "json": return json()
    case "css": return css()
    case "html": case "htm": return html()
    case "md": case "mdx": case "markdown": return markdown()
    case "py": return python()
    case "rs": return rust()
    case "go": return go()
    case "yaml": case "yml": return yaml()
    case "toml": return StreamLanguage.define(toml)
    case "sh": case "bash": case "zsh": return StreamLanguage.define(shell)
    default: return []
  }
}

const externalChange = Annotation.define<boolean>()
const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--ui-code-bg)", color: "var(--ui-code-fg)", fontSize: "13px" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono, monospace)", lineHeight: "24px" },
  ".cm-content": { padding: "16px 0", caretColor: "var(--ui-code-accent)", unicodeBidi: "isolate" },
  ".cm-line": { padding: "0 20px" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": { backgroundColor: "var(--ui-code-bg)", color: "var(--ui-code-muted)", borderColor: "var(--ui-code-border)" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--ui-code-surface)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--ui-code-hover-bg)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ui-code-accent)" },
  "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket, .cm-selectionMatch, & .cm-searchMatch": { backgroundColor: "var(--ui-code-hover-bg)", outline: "1px solid var(--ui-code-border)" },
  "& .cm-searchMatch-selected": { backgroundColor: "var(--ui-code-hover-bg)", outline: "1px solid var(--ui-code-accent)" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--ui-code-surface)", color: "var(--ui-code-muted)", borderColor: "var(--ui-code-border)" },
  ".cm-panels": { backgroundColor: "var(--ui-code-bg)", color: "var(--ui-code-fg)" },
  ".cm-panels-top": { borderBottomColor: "var(--ui-code-border)" },
  ".cm-textfield, .cm-button": { background: "var(--ui-code-surface)", color: "var(--ui-code-fg)", border: "1px solid var(--ui-code-border)", borderRadius: "4px" },
  ".cm-button:hover": { background: "var(--ui-code-hover-bg)" },
  ".cm-panel input:focus-visible, .cm-panel button:focus-visible": { outline: "2px solid var(--ui-code-accent)", outlineOffset: "1px" },
})

/** Only imported by the file workspace's dynamic source-editor boundary. */
export default function StudioCodeEditor(input: StudioCodeEditorInput) {
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const latest = useRef(input)
  latest.current = input
  const lastEmitted = useRef<string | null>(null)
  const valueIsEditorEcho = useRef(false)
  const revealedNonce = useRef<number | null>(null)
  const phraseConfig = useRef(new Compartment())
  const { t } = useCodevalancheStudioLocalization()
  const phrases = Object.fromEntries(Object.entries(STUDIO_CODE_EDITOR_PHRASE_KEYS).map(([phrase, key]) => [phrase, t(key)]))
  const phraseSignature = JSON.stringify(phrases)

  useEffect(() => {
    if (!host.current) return
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), history(), foldGutter(),
          drawSelection(), dropCursor(), EditorState.allowMultipleSelections.of(true),
          indentOnInput(), indentUnit.of("  "), bracketMatching(), closeBrackets(),
          rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(),
          search({ top: true }), languageForPath(input.path), syntaxHighlighting(codevalancheStudioCodeHighlighting), theme,
          phraseConfig.current.of(EditorState.phrases.of(JSON.parse(phraseSignature))),
          EditorView.contentAttributes.of({ "aria-label": latest.current.ariaLabel, dir: "ltr", spellcheck: "false" }),
          keymap.of([
            ...(["Ctrl-s", "Meta-s"] as const).map(key => ({ key, scope: "editor search-panel", run: () => { if (latest.current.canSave) latest.current.onSave(); return true } })),
            { key: "Mod-g", run: gotoLine },
            ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab,
          ]),
          EditorView.updateListener.of(update => {
            if (!update.docChanged || update.transactions.every(tr => tr.annotation(externalChange))) return
            const content = update.state.doc.toString()
            lastEmitted.current = content
            latest.current.onChange(content)
          }),
        ],
      }),
    })
    viewRef.current = view
    return () => { viewRef.current = null; lastEmitted.current = null; view.destroy() }
    // A file identity gets a fresh history; edits, saves and locale changes keep the view.
  }, [input.path])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const isEcho = lastEmitted.current === input.value
    valueIsEditorEcho.current = isEcho
    lastEmitted.current = null
    if (isEcho) return
    const content = input.value.replace(/\r\n?/g, "\n")
    if (view.state.doc.toString() !== content) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content }, annotations: [externalChange.of(true), Transaction.addToHistory.of(false)] })
    }
  }, [input.value])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.contentDOM.setAttribute("aria-label", input.ariaLabel)
    view.dispatch({ effects: phraseConfig.current.reconfigure(EditorState.phrases.of(JSON.parse(phraseSignature))) })
  }, [phraseSignature, input.ariaLabel])

  useEffect(() => {
    const view = viewRef.current
    if (!view || !input.reveal) return
    if (valueIsEditorEcho.current && revealedNonce.current === input.reveal.nonce) return
    revealedNonce.current = input.reveal.nonce
    const number = Math.max(1, input.reveal.lineNumber)
    const range = number > view.state.doc.lines ? { from: view.state.doc.length, to: view.state.doc.length } : view.state.doc.line(number)
    view.dispatch({ selection: { anchor: range.from, head: range.to }, scrollIntoView: true })
    view.focus()
  }, [input.reveal?.nonce, input.reveal?.lineNumber, input.path, input.value])

  return <div ref={host} dir="ltr" className="min-h-0 flex-1 overflow-hidden" />
}
