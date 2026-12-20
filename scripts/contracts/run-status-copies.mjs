// P04 (execuția 36): one canonical definition per persistent run model, and no
// uncontrolled copy of it.
//
// The canonical vocabularies live in Rust: `RunStatus` and `StudioStatus`
// (`kernel_run_status.rs`), the event catalogue `event_kinds!`
// (`kernel_event_kind.rs`). The agent-message generator turns the two status
// enums into TypeScript; this check (gate step `copii-model-rulare` in
// `scripts/disciplina/poarta.mjs`, beside the generator's `status-rulare`) refuses:
//   1. a free-string event-kind or status comparison in the kernel reducer or
//      log validator (the kernel classifies through its enums only);
//   2. a client event catalogue that differs from the engine's;
//   3. a status table, transition table, companion schema or running-work list
//      whose statuses differ from the engine's;
//   3b. a client run-state type whose keys, tool-call or question phases
//      differ from what the engine writes;
//   4. a copy of a message's turn status (`runStatus`/`terminalStatus`) that
//      differs from the Rust turn ledger contract;
//   5. a NEW hand-written TypeScript union or array of run statuses outside the
//      reviewed list in `run-status-copies.json` (and a stale entry there).
//
//   node scripts/contracts/run-status-copies.mjs   (alone; prints OPRIT lines)
import { globSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const repo = fileURLToPath(new URL("../../", import.meta.url))
const read = (file) => readFileSync(path.join(repo, file), "utf8").replace(/\r\n/g, "\n")
const engine = "desktop/native/rust/codevalanche-agent-runtime/src/"
const reviewedFile = "scripts/contracts/run-status-copies.json"
const tableFile = "lib/agent/codevalancheAgentRunStatusTable.ts"
const transitionsFile = "lib/agent/codevalancheAgentRunTransitions.ts"
const eventKindsFile = "lib/agent/codevalancheAgentEventKinds.ts"
const companionSchema = "desktop/bridge/companionProtocol.schema.json"
const runningWorkFile = engine + "http/runs/history_running.rs"
/** Control-stream kinds: the Projects domain, owned by `codevalanche-projects-lead` (`is_control_kind`). */
const projectKinds = ["project.created", "project.transition"]

// The three client files hold type-only imports, so Node loads them as they are.
import * as table from "../../lib/agent/codevalancheAgentRunStatusTable.ts"
const CODEVALANCHE_AGENT_RUN_STATUS_TABLE_ROWS = table.CODEVALANCHE_AGENT_RUN_TABLE_STATUSES
  .map(status => [status, table.readCodevalancheAgentRunStatusCapabilities(status)])
import { CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS } from "../../lib/agent/codevalancheAgentRunTransitions.ts"
import { CODEVALANCHE_AGENT_EVENT_KINDS } from "../../lib/agent/codevalancheAgentEventKinds.ts"

const sorted = (list) => [...list].sort()
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
const describe = (expected, actual) => {
  const missing = expected.filter(item => !actual.includes(item))
  const extra = actual.filter(item => !expected.includes(item))
  return [missing.length ? `lipsesc ${missing.join(", ")}` : "", extra.length ? `în plus ${extra.join(", ")}` : ""].filter(Boolean).join("; ")
}

/** The Rust source without its `#[cfg(test)]` modules. */
function productRust(file) {
  const text = read(file)
  const test = text.indexOf("#[cfg(test)]\nmod ")
  return test < 0 ? text : text.slice(0, test)
}

/** 1. The kernel decides by its enums, never by comparing a free string. */
export function kernelFreeStrings() {
  const problems = []
  const eventKind = /"(?:run|tool|user_question|approval|evidence|budget|claim|lease|authority|external_diff|plan)\.[a-z_.]+"/g
  const statusRead = /\["status"\]\s*(?:==|!=)\s*"/g
  for (const file of [engine + "kernel.rs", engine + "kernel_validation.rs"]) {
    const lines = productRust(file).split("\n")
    lines.forEach((line, index) => {
      if (/^\s*\/\//.test(line)) return
      // `authority.denied` is also an error code: the outcome rules compare it with `code`, not a kind.
      const errorCodeList = /"authority\.denied"/.test(line) &&
        lines.slice(index, index + 10).some(next => /contains\(&code\)/.test(next))
      if (line.match(eventKind) && !errorCodeList) problems.push(`${file}:${index + 1} — tip de eveniment comparat ca șir liber; folosește EventKind (${line.trim()})`)
      if (line.match(statusRead)) problems.push(`${file}:${index + 1} — status comparat ca șir liber; folosește RunStatus/QuestionStatus/ToolStatus (${line.trim()})`)
    })
  }
  return problems
}

/** The wire names of the `event_kinds!` list. */
export function rustEventKinds(text = read(engine + "kernel_event_kind.rs")) {
  const body = text.split("\nevent_kinds! {\n")[1]?.split("\n}")[0]
  const kinds = body ? [...body.matchAll(/^\s+[A-Z]\w* => "([a-z_.]+)",$/gm)].map(([, kind]) => kind) : []
  if (!kinds.length) throw new Error(`OPRIT ${engine}kernel_event_kind.rs — lista event_kinds! nu poate fi citită.`)
  return kinds
}

/** The members of a Rust `const NAME: [&str; N] = [ ... ];`. */
function rustStringArray(file, name) {
  const body = read(file).split(`const ${name}: [&str; `)[1]?.split("];")[0]
  return body ? [...body.matchAll(/"([a-z_]+)"/g)].map(([, value]) => value) : null
}

/** 2 and 3. Every other canonical copy has the engine's members. */
export function vocabularyCopies({ runStatuses, projectionStatuses }) {
  const problems = []
  const rustKinds = rustEventKinds()
  const clientKinds = [...CODEVALANCHE_AGENT_EVENT_KINDS]
  if (!same(clientKinds, [...rustKinds, ...projectKinds])) {
    problems.push(`${eventKindsFile} — catalogul de evenimente diferă de event_kinds! din motor (${describe([...rustKinds, ...projectKinds], clientKinds)})`)
  }
  const tableStatuses = CODEVALANCHE_AGENT_RUN_STATUS_TABLE_ROWS.map(([status]) => status)
  const known = [...new Set([...runStatuses, ...projectionStatuses])]
  if (!same(tableStatuses, known)) {
    problems.push(`${tableFile} — rândurile tabelului diferă de RunStatus ∪ StudioStatus (${describe(known, tableStatuses)})`)
  }
  const transitionStatuses = Object.keys(CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS)
  if (!same(transitionStatuses, runStatuses)) {
    problems.push(`${transitionsFile} — tabelul tranzițiilor diferă de RunStatus (${describe(runStatuses, transitionStatuses)})`)
  }
  const companion = JSON.parse(read(companionSchema)).$defs?.CompanionRunStatus?.enum ?? []
  if (!same(companion, runStatuses)) {
    problems.push(`${companionSchema} — CompanionRunStatus diferă de RunStatus (${describe(runStatuses, companion)})`)
  }
  const listed = rustStringArray(runningWorkFile, "LISTED") ?? []
  const listedInTable = CODEVALANCHE_AGENT_RUN_STATUS_TABLE_ROWS.filter(([, row]) => row?.listedAsRunningWork).map(([status]) => status)
  if (!same(listed, listedInTable)) {
    problems.push(`${runningWorkFile} — LISTED diferă de coloana listedAsRunningWork din ${tableFile} (${describe(listedInTable, listed)})`)
  }
  return problems
}

const kernelTypesFile = "lib/agent/codevalancheAgentWireTypes.ts"

/** The top-level keys of the Rust reduced state, read from `empty_state()`. */
export function rustRunStateKeys(text = read(engine + "kernel.rs")) {
  const literal = text.split("pub fn empty_state() -> Value {\n    json!(")[1]?.split(")\n}")[0]
  if (!literal) throw new Error(`OPRIT ${engine}kernel.rs — empty_state() nu poate fi citit.`)
  const initial = Object.keys(JSON.parse(literal.replace(/RunStatus::Idle/g, '"idle"')))
  // Plus the keys the reducer adds later (`s["key"] = …`, `state.insert("key", …)`).
  const written = [...productRust(engine + "kernel.rs").matchAll(/\bs\["(\w+)"\]\s*=(?!=)|\bstate\.insert\("(\w+)"/g)].map(([, a, b]) => a ?? b)
  return [...new Set([...initial, ...written])]
}

/** `{ name: optional }` for the members of a TypeScript object type alias. */
export function typeMembers(file, name, text = read(file)) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const alias = source.statements.find(statement => ts.isTypeAliasDeclaration(statement) && statement.name.text === name)
  if (!alias || !ts.isTypeLiteralNode(alias.type)) throw new Error(`OPRIT ${file} — tipul ${name} nu poate fi citit.`)
  return new Map(alias.type.members.filter(ts.isPropertySignature).map(member => [member.name.getText(source), member]))
}

/** The string members of a property's union type. */
function unionOf(member) {
  return member?.type && ts.isUnionTypeNode(member.type)
    ? member.type.types.filter(ts.isLiteralTypeNode).map(type => type.literal.text)
    : []
}

/** The serde wire names of a Rust enum in `kernel_event_kind.rs`. */
function rustEnumWires(name, text = read(engine + "kernel_event_kind.rs")) {
  const body = text.split(`\npub(crate) enum ${name} {\n`)[1]?.split("\n}")[0] ?? ""
  return [...body.matchAll(/#\[serde\(rename = "([a-z_]+)"\)\]/g)].map(([, wire]) => wire)
}

/**
 * The reduced run state's SHAPE: every key the engine writes (`empty_state()`)
 * is a key of the client type, every required client key is one the engine
 * writes, and the tool-call and question phases are the engine's words. A key
 * only the client knows must be optional and reviewed (`stateClientOnly`).
 */
export function runStateShapeProblems(reviewed = JSON.parse(read(reviewedFile)), publicSource = productRust(engine + "http/runs/public.rs")) {
  const problems = []
  // Read-time fields decorate the HTTP response, never the persisted snapshot.
  const projected = [...publicSource.matchAll(/value\["state"\]\["(\w+)"\] = /g)].map(([, key]) => key)
  // Only the engine knows why a run was cancelled. A consumer reads
  // stopBoundary.whenClosed, never the persisted marker. Prove the mapping
  // and its removal instead of admitting arbitrary server-only members.
  const stored = rustRunStateKeys()
  const removed = [...publicSource.matchAll(/\bstate\.remove\("(\w+)"\);/gu)].map(([, key]) => key)
  const boundary = 'value["state"]["stopBoundary"] = super::super::turn_verdict::stop_boundary(&value["state"]);'
  const removal = 'state.remove("stoppedWhenClosed");'
  const verdict = productRust(engine + "http/runs/turn_verdict.rs")
  if (!stored.includes("stoppedWhenClosed") || !same(removed, ["stoppedWhenClosed"])
    || !publicSource.includes(boundary) || publicSource.indexOf(removal) <= publicSource.indexOf(boundary)
    || !/state\["stoppedWhenClosed"\] == true => \{\s*return json!\(\{"phase":"cancelled","whenClosed":true\}\);/u.test(verdict)) {
    problems.push("stoppedWhenClosed trebuie proiectat în stopBoundary.whenClosed și eliminat din răspunsul public")
  }
  const rust = [...stored.filter(key => key !== "stoppedWhenClosed"), ...projected]
  const client = typeMembers(kernelTypesFile, "CodevalancheAgentRunState")
  if (client.has("stoppedWhenClosed")) problems.push("stoppedWhenClosed este privat; folosește stopBoundary.whenClosed")
  for (const key of projected) {
    if (!client.get(key)?.questionToken) problems.push(`${kernelTypesFile} — cheia HTTP ${key} trebuie să fie opțională pentru jurnale vechi`)
  }
  const clientOnly = new Set((reviewed.stateClientOnly ?? []).map(entry => entry.key))
  for (const key of rust) {
    if (!client.has(key)) problems.push(`${kernelTypesFile} — CodevalancheAgentRunState nu are cheia ${key} pe care motorul o scrie (kernel.rs empty_state)`)
  }
  for (const [key, member] of client) {
    if (rust.includes(key)) continue
    if (!member.questionToken) problems.push(`${kernelTypesFile} — CodevalancheAgentRunState cere cheia ${key}, pe care motorul nu o scrie`)
    else if (!clientOnly.has(key)) problems.push(`${kernelTypesFile} — cheie ${key} doar în client; adaug-o, cu motivul, la stateClientOnly în ${reviewedFile}`)
  }
  for (const key of clientOnly) {
    if (!client.has(key) || rust.includes(key)) problems.push(`${reviewedFile} — stateClientOnly.${key} nu mai e o cheie doar a clientului; scoate-o`)
  }
  const tool = unionOf(typeMembers(kernelTypesFile, "CodevalancheAgentToolCallProjection").get("status"))
  if (!same(tool, rustEnumWires("ToolStatus"))) {
    problems.push(`${kernelTypesFile} — statusul apelului de unealtă diferă de ToolStatus (${describe(rustEnumWires("ToolStatus"), tool)})`)
  }
  const question = unionOf(typeMembers(kernelTypesFile, "CodevalancheAgentUserQuestionProjection").get("status"))
  if (!same(question, rustEnumWires("QuestionStatus"))) {
    problems.push(`${kernelTypesFile} — statusul întrebării diferă de QuestionStatus (${describe(rustEnumWires("QuestionStatus"), question)})`)
  }
  return problems
}

/**
 * The status a conversation message keeps of its turn (`runStatus`, the turn
 * ledger's `terminalStatus`). Canonical: the turn ledger contract in Rust. Each
 * listed file holds one or more copies (a match arm, a union, a zod enum, an
 * array) on one line; every such line must name exactly the canonical words.
 */
const turnLedgerCanonical = "desktop/native/rust/codevalanche-conversations/src/canonical_turns_contract.rs"
const turnStatusCopies = [
  "desktop/native/rust/codevalanche-conversations/src/messages/mod.rs",
  "desktop/native/rust/codevalanche-conversations/src/messages/runtime.rs",
  "lib/codevalanche/workspace/conversationTurnLedgerContract.ts",
  "lib/codevalanche/workspace/workspaceConversationMessages.ts",
  "lib/codevalanche/workspace/workspaceAgentToolResultTypes.ts",
]
export function turnStatusVocabulary(text = read(turnLedgerCanonical)) {
  const block = text.split("if ![")[1]?.split('.any(|s| raw.get("terminalStatus")')[0] ?? ""
  return [...block.matchAll(/"([a-z_]+)"/g)].map(([, word]) => word)
}
export function turnStatusCopyProblems() {
  const canonical = turnStatusVocabulary()
  if (!canonical.includes("completed_with_warnings")) return [`${turnLedgerCanonical} — lista terminalStatus nu poate fi citită`]
  const problems = []
  for (const file of turnStatusCopies) {
    const lines = read(file).split("\n")
    let copies = 0
    lines.forEach((line, index) => {
      if (!line.includes('"completed_with_warnings"') || /===|=>/.test(line)) return
      copies += 1
      const words = [...line.matchAll(/"([a-z_]+)"/g)].map(([, word]) => word).filter(word => word !== "runStatus" && word !== "terminalStatus")
      if (!same(words, canonical)) problems.push(`${file}:${index + 1} — statusul turei diferă de ${turnLedgerCanonical} (${describe(canonical, words)})`)
    })
    if (!copies) problems.push(`${file} — nu mai are copia statusului turei; scoate-l din lista turnStatusCopies`)
  }
  return problems
}

const productGlobs =["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "desktop/**/*.{ts,tsx,mts}"]
const isProduct = (file) => !file.includes("node_modules/") && !file.startsWith("lib/generated/") &&
  !file.includes("/generated/") && !/(?:^|\/)tests?\//.test(file) && !/\.(?:test|spec)\.[mc]?tsx?$/.test(file) && !file.endsWith(".d.ts")

/**
 * 4. Every hand-written TypeScript union type or array literal that lists at
 * least three run statuses, of which one names a run phase only a status uses
 * (`waiting_*`, `cancel_requested`, `interrupted`, `running_external_agent`,
 * `external_diff_*`), and whose string members are all run statuses.
 */
export function handWrittenStatusLists({ runStatuses, projectionStatuses }, files = null) {
  const statuses = new Set([...runStatuses, ...projectionStatuses])
  const phaseOnly = new Set([...statuses].filter(status => /^(?:waiting_|cancel_requested$|interrupted$|running_external_agent$|external_diff_)/.test(status)))
  const found = []
  const list = files ?? globSync(productGlobs, { cwd: repo }).map(file => file.split(path.sep).join("/")).filter(isProduct).sort()
  for (const file of list) {
    const text = read(file)
    if (![...phaseOnly].some(status => text.includes(`"${status}"`) || text.includes(`'${status}'`))) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (node) => {
      let members = null
      if (ts.isUnionTypeNode(node)) {
        members = node.types.filter(type => !(type.kind === ts.SyntaxKind.LiteralType && type.literal.kind === ts.SyntaxKind.NullKeyword) && type.kind !== ts.SyntaxKind.UndefinedKeyword)
          .map(type => ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal) ? type.literal.text : null)
      } else if (ts.isArrayLiteralExpression(node)) {
        members = node.elements.map(element => ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element) ? element.text : null)
      }
      if (members && members.length >= 3 && members.every(member => member !== null && statuses.has(member)) &&
          members.some(member => phaseOnly.has(member))) {
        found.push({ file, kind: ts.isUnionTypeNode(node) ? "union" : "array", members, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

const keyOf = (entry) => `${entry.file}|${entry.kind}|${entry.members.join(",")}`

/** Hand-written lists not in the reviewed file, and reviewed entries that no longer exist. */
export function unreviewedStatusLists(vocabulary, reviewed = JSON.parse(read(reviewedFile))) {
  const problems = []
  const found = handWrittenStatusLists(vocabulary)
  const reviewedFiles = new Set(reviewed.files.map(entry => entry.file))
  const reviewedLists = new Set(reviewed.lists.map(keyOf))
  const seen = new Set()
  for (const entry of found) {
    if (reviewedFiles.has(entry.file)) continue
    seen.add(keyOf(entry))
    if (!reviewedLists.has(keyOf(entry))) {
      problems.push(`${entry.file}:${entry.line} — listă de statusuri scrisă de mână (${entry.kind}: ${entry.members.join(", ")}); citește tabelul ${tableFile} sau tipul generat, ori adaugă intrarea, cu motivul, în ${reviewedFile}`)
    }
  }
  for (const entry of reviewed.lists) {
    if (!seen.has(keyOf(entry))) problems.push(`${reviewedFile} — intrare care nu mai există: ${keyOf(entry)}; scoate-o`)
  }
  for (const entry of reviewed.files) {
    if (!found.some(list => list.file === entry.file)) problems.push(`${reviewedFile} — fișier fără liste de statusuri: ${entry.file}; scoate-l`)
  }
  return problems
}

export function runStatusCopyProblems(vocabulary) {
  return [...kernelFreeStrings(), ...vocabularyCopies(vocabulary), ...runStateShapeProblems(), ...turnStatusCopyProblems(), ...unreviewedStatusLists(vocabulary)]
}

export function checkRunStatusCopies(vocabulary) {
  const problems = runStatusCopyProblems(vocabulary)
  if (problems.length) throw new Error(problems.join("\nOPRIT "))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const contract = JSON.parse(read(engine + "http/message_contract.json"))
  const problems = runStatusCopyProblems({ runStatuses: contract.runStatuses, projectionStatuses: contract.projectionStatuses })
  if (problems.length) {
    console.error(problems.map(problem => `OPRIT ${problem}`).join("\n"))
    process.exitCode = 1
  } else {
    console.log("run-status-copies: verde")
  }
}
