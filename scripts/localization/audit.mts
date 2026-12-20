import ts from "typescript"
import type { CodevalancheLocaleKeyDefinition } from "../../lib/localization/codevalancheLocaleKeys.ts"
import type { CodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import { listCodevalancheMessagePlaceholders } from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import { propozitiiNoiRust } from "../disciplina/texte-rust.mjs"

export type Finding = { id: string; kind: string; key: string; locale?: string; form?: string; file?: string; line?: number; rendered?: boolean; message: string }
type Definition = Pick<CodevalancheLocaleKeyDefinition, "key" | "placeholders" | "plural">

export function inspectRustCopy(root: string): Finding[] {
  return propozitiiNoiRust(root).map(({ cale, text }) => ({
    id: `rust-ui:${cale}:${text}`,
    kind: "rust-ui",
    key: text,
    file: cale,
    message: `${cale}: propoziție nouă în Rust ${JSON.stringify(text)}. Întoarce un cod și parametri și scrie textul în fișierele de limbi.`,
  }))
}

/** A count may be spelled out. Without any reports there are no authors to name. */
export function mayOmitParameter(key: string, form: string, name: string) {
  return (name === "count" && ["zero", "one", "two"].includes(form))
    || (form === "zero" && key === "studio.coordinator.reports.summary" && name === "names")
}

export function inspectResources(definitions: readonly Definition[], bundles: readonly Pick<CodevalancheLocaleBundle, "locale" | "messages">[]): Finding[] {
  const findings: Finding[] = []
  for (const bundle of bundles) for (const definition of definitions) {
    const value = bundle.messages[definition.key]
    const prefix = `${bundle.locale}:${definition.key}`
    if (value === undefined || (typeof value === "string" ? !value.trim() : !value.other?.trim())) {
      findings.push({id:`missing:${prefix}`,kind:"missing",key:definition.key,locale:bundle.locale,message:`${bundle.locale}/${definition.key}: traducerea lipsește sau este goală; adaugă textul în pachetul limbii.`})
      continue
    }
    const expected = [...(definition.placeholders ?? [])].sort()
    const actual = listCodevalancheMessagePlaceholders(value)
    if (JSON.stringify(expected) !== JSON.stringify(actual)) findings.push({id:`parameters:${prefix}`,kind:"parameters",key:definition.key,locale:bundle.locale,message:`${bundle.locale}/${definition.key}: parametri ${JSON.stringify(actual)} în loc de ${JSON.stringify(expected)}; păstrează parametrii declarați în traducere.`})
    // A singular can express 1 as a word; other parameters must survive every form.
    if (typeof value !== "string") for (const [form, text] of Object.entries(value)) {
      if (!text.trim()) findings.push({id:`missing:${prefix}:${form}`,kind:"missing",key:definition.key,locale:bundle.locale,form,message:`${bundle.locale}/${definition.key}/${form}: forma de plural este goală; adaugă traducerea pentru această formă.`})
      const names = listCodevalancheMessagePlaceholders(text)
      const absent = expected.filter(name => !mayOmitParameter(definition.key, form, name) && !names.includes(name))
      if (absent.length) findings.push({id:`parameters:${prefix}:${form}`,kind:"parameters",key:definition.key,locale:bundle.locale,form,message:`${bundle.locale}/${definition.key}/${form}: lipsesc parametrii ${absent.join(", ")}; adaugă-i în această formă de plural.`})
    }
  }
  return findings
}

export const TERMINAL_ENTRY = "lib/desktop/terminal/codevalanche.mjs"

export function inspectUsage(definitions: readonly Definition[], sources: Record<string,string>, terminalKeys?: readonly string[]): Finding[] {
  const keys = new Set(definitions.map(d=>d.key))
  const roots = new Set(definitions.map(d=>d.key.split(".")[0]))
  const hasRoot = (value: string) => value.includes(".") && roots.has(value.split(".")[0])
  // Match a dotted prefix in constant time, including in files containing
  // thousands of unrelated sentences ending in a period.
  const keyPrefixes = new Set<string>()
  for (const key of keys) {
    for (let i = key.indexOf("."); i >= 0; i = key.indexOf(".", i + 1)) keyPrefixes.add(key.slice(0, i + 1))
  }
  const used = new Set<string>()
  const prefixes = new Set<string>()
  const missing: Finding[] = []
  for (const [file,text] of Object.entries(sources)) {
    const terminal = file === TERMINAL_ENTRY && terminalKeys ? new Set(terminalKeys) : null
    const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,/\.tsx$/.test(file)?ts.ScriptKind.TSX:ts.ScriptKind.TS)
    function visit(node: ts.Node) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (keys.has(node.text)) used.add(node.text)
        if (keyPrefixes.has(node.text)) prefixes.add(node.text)
      }
      if (ts.isTemplateExpression(node) && hasRoot(node.head.text)) prefixes.add(node.head.text)
      if (ts.isCallExpression(node) && (terminal ? /^(?:t|fail)$/.test(node.expression.getText(source)) : /^(?:(?:\w+\.)?t|studioT|settingsT|translateCodevalancheStudio|translateCodevalancheSettings|createCodevalancheStudioMessage|createCodevalancheSettingsMessage)$/.test(node.expression.getText(source)))) {
        const first = node.arguments[0]
        if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) && !(terminal ?? keys).has(first.text)) {
          const line = source.getLineAndCharacterOfPosition(first.getStart(source)).line+1
          missing.push({id:`used-missing:${file}:${first.text}`,kind:"used-missing",key:first.text,file,line,message:`${file}:${line}: cheia ${first.text} este folosită dar nedeclarată; declar-o și traduce-o în toate limbile.`})
        }
      }
      ts.forEachChild(node,visit)
    }
    visit(source)
  }
  const usedPrefixes = [...prefixes]
  return [...definitions.filter(d=>!used.has(d.key)&&!usedPrefixes.some(prefix=>d.key.startsWith(prefix))).map(d=>({id:`orphan:${d.key}`,kind:"orphan",key:d.key,message:`${d.key}: cheia nu are consumatori în sursele analizate; verifică utilizările dinamice și elimină cheia și traducerile dacă este orfană.`})),...missing]
}

export function compareExceptions(findings: readonly Pick<Finding,"id">[], exceptions: Record<string,string>, ceiling: readonly string[],
  reviewedUi?: (id: string) => boolean): string[] {
  const current = new Set(findings.map(f=>f.id))
  const initial = new Set(ceiling)
  return [
    ...findings.filter(f=>!Object.hasOwn(exceptions,f.id) && !(f.id.startsWith("ui:") && reviewedUi?.(f.id))).map(f=>`${f.id}: problemă nouă; repară sursa fără să extinzi lista de excepții.`),
    ...Object.keys(exceptions).filter(id=>!initial.has(id)).map(id=>`${id}: excepția nu exista în auditul inițial; elimin-o și repară problema.`),
    ...ceiling.filter(id=>!Object.hasOwn(exceptions,id)).map(id=>`${id}: plafonul încă permite o excepție retrasă; șterge ID-ul și din plafon.`),
    ...Object.keys(exceptions).filter(id=>!current.has(id)).map(id=>`${id}: problema a dispărut; șterge excepția și ID-ul din plafon.`),
  ]
}
