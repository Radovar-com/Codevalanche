import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import ts from "typescript"

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const failureWords = /error|fail|warn|wrong|refus|unavailable|denied|invalid|not[ _]*found|timeout|timedout|could[ ]*not|couldn't|can't|cannot|unable|blocked|expired|unreachable|conflict|not[ _]*ready|disconnect|revoked|missing|unsupported|not[ ]*installed|offline|interrupted|irreversib|permanent|cannot be undone|will be deleted/i
const keyPattern = /^(?:studio|settings|browserRemote|common|onboarding)\.[\w.]+$/
const supportCode = /\bCV-[A-Z0-9]+(?:-[A-Z0-9]+)+\b/

export function excluded(file, text = "") {
  return /(?:project|workspace)(?:Menu|Delete|Rename|Settings|Protection|Budget)|(?:AiProvider|AnthropicUnified|CodexConnection|ApiKeys|LocalAi|LocalModel|LocalEngine|ModelSettings|ProviderOfficial)/i.test(file)
    || /(?:local-ai|local-model|\/providers\/|\/models\/|\/projects\/)/i.test(file)
    || /^(?:settings\.(?:localModels|providers|anthropic|codex|gemini|apiKeys)|studio\.(?:project|projects|models|modelPicker))\./i.test(text)
}

function* files(directory) {
  if (!fs.existsSync(directory)) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (["node_modules", ".git", ".next", "target", "__tests__", "tests"].includes(entry.name)) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) yield* files(full)
    else if (/\.(?:[cm]?[jt]sx?|rs|html)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) yield full
  }
}

function fingerprint(file, kind, expression) {
  return crypto.createHash("sha256").update(`${file}\n${kind}\n${expression.replace(/\s+/g, " ")}`).digest("hex").slice(0, 24)
}

export function scanSource(file, content) {
  const rows = []
  const add = (kind, expression, offset, certainty = "BĂNUIALĂ") => {
    const keys = [...new Set([...expression.matchAll(/["'`]((?:studio|settings|browserRemote|common|onboarding)\.[\w.]+)["'`]/g)].map(match => match[1]))]
    rows.push({ id: fingerprint(file, kind, expression), file, line: content.slice(0, offset).split("\n").length,
      kind, expression, keys, excluded: excluded(file, keys[0]), certainty })
  }
  if (/\.rs$/.test(file)) {
    for (const match of content.matchAll(/(?:Err\(|\.map_err\(|"(?:error|message|code)"\s*:|\b(?:error|failure|failed_reason)\s*:)[^\n]+/g)) add("native-candidate", match[0], match.index)
    return rows
  }
  if (/\.html$/.test(file)) {
    for (const match of content.matchAll(/[^\n]*(?:role=["']alert|data-i18n[^=]*=["'][^"']*(?:error|fail|warn))[^\n]*/g)) add("native-page-candidate", match[0].trim(), match.index)
    return rows
  }
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  function visit(node) {
    if (!file.includes("/bundles/") && ts.isStringLiteralLike(node)) {
      if (keyPattern.test(node.text) && failureWords.test(node.text)) add("translation-use", node.getText(source), node.getStart(source))
      else if (failureWords.test(node.text) && /\s/.test(node.text) && !/[\n\r]/.test(node.text)) add("literal-candidate", node.getText(source), node.getStart(source))
    }
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name) && keyPattern.test(node.name.text)) {
      const key = node.name.text
      if (failureWords.test(key) || failureWords.test(node.initializer.getText(source))) add("bundle-candidate", node.getText(source), node.getStart(source))
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isElementAccessExpression(node.expression) && ts.isStringLiteralLike(node.expression.argumentExpression)
        ? `${node.expression.expression.getText(source)}.${node.expression.argumentExpression.text}` : node.expression.getText(source)
      const first = node.arguments[0]
      const failureState = first && ts.isObjectLiteralExpression(first) && first.properties.some(property => ts.isPropertyAssignment(property)
        && /^(?:tone|variant|type|status)$/.test(property.name.getText(source)) && ts.isStringLiteralLike(property.initializer)
        && /error|warn|fail|destructive/i.test(property.initializer.text))
      if ((/^(?:toast\.(?:error|warning)|(?:set|show|add)\w*(?:Error|Warning|Notice)(?:Message|Text)?|(?:(?:window|globalThis)\.)?alert)$/.test(callee) || failureState) && node.arguments.length
        && !["null", '""', "''", "false"].includes(node.arguments[0].getText(source))) add("ui-sink", node.getText(source), node.getStart(source), "SINK_CONFIRMAT; conținut dinamic de urmărit")
      if (/^app\/api\//.test(file) && /(?:fail|failure|errorResponse|badRequest|json)$/.test(callee) && failureWords.test(node.getText(source))) add("api-candidate", node.getText(source), node.getStart(source))
    }
    if (ts.isPropertyAssignment(node) && /^app\/api\//.test(file) && /^(?:error|message|failedReason)$/.test(node.name.getText(source))) add("api-field", node.getText(source), node.getStart(source))
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node
      const tag = opening.tagName.getText(source)
      const attrs = opening.attributes.getText(source)
      if (/role\s*=\s*["']alert["']/.test(attrs) || /(?:Error|Warning|Failure|Notice|Dialog|Toast)/.test(tag)) add("ui-render", node.getText(source), node.getStart(source))
    }
  }
  // Generated expressions can be thousands of nodes deep. Keep source order without consuming the call stack.
  const pending = [source]
  while (pending.length) {
    const node = pending.pop()
    visit(node)
    const start = pending.length
    ts.forEachChild(node, child => { pending.push(child) })
    for (let l = start, r = pending.length - 1; l < r; ++l, --r) {
      [pending[l], pending[r]] = [pending[r], pending[l]]
    }
  }
  return rows
}

export function inventory(base = root) {
  const rows = []
  for (const dir of ["app", "components", "lib", "desktop"]) {
    for (const full of files(path.join(base, dir))) {
      const file = path.relative(base, full).split(path.sep).join("/")
      // Only English source bundles; the other 16 are checked by the guard.
      if (file.includes("/bundles/") && !/\/en(?:Studio|Settings)?\.ts$/.test(file)) continue
      rows.push(...scanSource(file, fs.readFileSync(full, "utf8")))
    }
  }
  return rows
}

export function sourceCoverage(base = root) {
  return ["app", "components", "lib", "desktop"].flatMap(dir => [...files(path.join(base, dir))])
    .map(file => path.relative(base, file).split(path.sep).join("/"))
    .filter(file => !file.includes("/bundles/") || /\/en(?:Studio|Settings)?\.ts$/.test(file))
}

export function buildInventoryReport(rows) {
  const bundles = new Map(localeFiles.map(locale => [locale, readLocale(locale)]))
  const contractFile = path.join(root, "audit/astra-76/message-contracts.json")
  const contracts = fs.existsSync(contractFile) ? JSON.parse(fs.readFileSync(contractFile, "utf8")) : {}
  const facts = key => {
    const english = bundles.get("en").get(key)
    const code = english && supportCode.exec(english.getText())?.[0]
    return { key, supportCode: code ?? contracts[key]?.code ?? "NEDEMONSTRAT",
      codeOwner: contracts[key]?.source ?? (code ? "bundle" : null),
      missingLocales: localeFiles.filter(locale => !bundles.get(locale).has(key)) }
  }
  return {
    version: 1,
    method: "AST TypeScript; candidați lexicali Rust/HTML. Acoperire statică, nu dovadă că toate fluxurile dinamice au fost exercitate.",
    questions: {
      H: "Ce s-a întâmplat pe limba omului? BĂNUIALĂ până la revizia semantică din subaudit.",
      A: "Există un buton sau pas util? BĂNUIALĂ până la urmărirea suprafeței și revizia textului.",
      T: "Sunt ascunse detaliile tehnice? BĂNUIALĂ până la urmărirea consumatorului; exemplele confirmate și testate sunt în subaudit.",
      J: "Sunt păstrate în jurnal? BĂNUIALĂ: scanarea nu demonstrează persistența, iar testele UI nu sunt teste de jurnal.",
      C: "supportCode din keys este constatat literal în bundle sau declarat într-un adaptor cu hash verificat; NEDEMONSTRAT nu înseamnă absent la runtime.",
      L: "missingLocales verifică existența directă în toate17 bundle-uri; nu validează semantic traducerea sau traseele fără chei.",
    },
    summary: Object.fromEntries([...new Set(rows.map(row => row.kind))].map(kind => [kind, rows.filter(row => row.kind === kind).length])),
    coverage: sourceCoverage(),
    rows: rows.map(row => ({ ...row, expression: row.expression.length > 320 ? `${row.expression.slice(0, 319)}…` : row.expression,
      assessment: ["H", "A", "T", "J", "C", "L"], keys: row.keys.map(facts) })),
  }
}

export const localeFiles = ["en", "ar", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]
export function readLocale(locale) {
  const messages = new Map()
  for (const suffix of ["", "Studio", "Settings"]) {
    const file = path.join(root, "lib/localization/bundles", `${locale}${suffix}.ts`)
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
    function visit(node) {
      if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name)) messages.set(node.name.text, node.initializer)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return messages
}

export function validateKeys(keys, bundles, contracts = {}) {
  const failures = []
  for (const key of keys) {
    const english = bundles.get("en")?.get(key)
    const embeddedCode = english && supportCode.exec(english.getText())?.[0]
    const contract = contracts[key]
    const code = embeddedCode ?? contract?.code
    if (!code) failures.push(`${key}: lipsește codul stabil CV-…`)
    if (!embeddedCode && contract) {
      const owner = path.resolve(root, contract.source)
      if (!owner.startsWith(`${root}${path.sep}`) || !fs.existsSync(owner)) failures.push(`${key}: adaptor absent`)
      else {
        const content = fs.readFileSync(owner, "utf8")
        if (!content.includes(contract.code)) failures.push(`${key}: codul declarat nu mai există în adaptor`)
        if (contract.sourceHash !== crypto.createHash("sha256").update(content).digest("hex")) failures.push(`${key}: adaptor modificat după revizie`)
      }
    }
    for (const [locale, messages] of bundles) {
      const message = messages.get(key)
      if (!message) failures.push(`${key}: lipsește traducerea ${locale}`)
      else if (embeddedCode && supportCode.exec(message.getText())?.[0] !== embeddedCode) failures.push(`${key}: cod diferit în ${locale}`)
      else if (locale !== "en" && message.getText().trim() === english?.getText().trim()) failures.push(`${key}: text englezesc în ${locale}`)
      if (message && !message.getText().replace(new RegExp(supportCode.source, "g"), "").replace(/[\s()[\].,;:!?"'-]/g, "")) failures.push(`${key}: lipsește propoziția în ${locale}`)
    }
  }
  return failures
}

export function validateNewSites(rows, legacyIds, bundles, adapters = [], contracts = {}) {
  const failures = []
  for (const row of rows) {
    if (legacyIds.has(row.id)) continue
    const adapter = adapters.find(entry => entry.file === row.file && entry.kind === row.kind && entry.expression === row.expression)
    if (adapter) {
      const source = fs.readFileSync(path.join(root, adapter.owner), "utf8")
      if (adapter.sourceHash !== crypto.createHash("sha256").update(source).digest("hex")) failures.push(`${row.file}:${row.line}: adaptor modificat după revizie`)
      failures.push(...validateKeys(adapter.keys, bundles, contracts))
      continue
    }
    if (row.kind === "ui-render" || row.kind === "ui-sink" && !isDirectTranslatedSink(row.expression)) {
      failures.push(`${row.file}:${row.line}: afișare dinamică nouă necesită un adaptor revizuit: ${row.expression.slice(0, 150)}`)
      continue
    }
    if (row.kind === "translation-use" && row.keys.some(key => contracts[key] && contracts[key].source !== row.file)) {
      failures.push(`${row.file}:${row.line}: codul este emis de alt adaptor; folosirea directă necesită revizie`)
      continue
    }
    if (row.keys.length) failures.push(...validateKeys(row.keys, bundles, row.kind === "ui-sink" ? {} : contracts).map(message => `${row.file}:${row.line}: ${message}`))
    else failures.push(`${row.file}:${row.line}: mesaj nou fără cheie tradusă și cod: ${row.expression.slice(0, 150)}`)
  }
  return failures
}

function isDirectTranslatedSink(expression) {
  const source = ts.createSourceFile("notice.ts", expression, ts.ScriptTarget.Latest, true)
  const statement = source.statements[0]
  if (!statement || !ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false
  const argument = statement.expression.arguments[0]
  return argument && ts.isCallExpression(argument)
    && /^(?:t|studioT|settingsT|translate|translator\.t)$/.test(argument.expression.getText(source))
    && argument.arguments.length === 1 && ts.isStringLiteralLike(argument.arguments[0])
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = inventory()
  const report = buildInventoryReport(rows)
  const target = process.argv[2] ?? "audit/astra-76/inventory.json"
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify({ target, summary: report.summary, scannedFiles: report.coverage.length, total: rows.length }))
}
