// Inputs only. The native and TypeScript implementations supply their own results.
import { messageCases, messageFamilies } from "./message-parity-corpus.mjs"

export const seed = 0x41c7b93d
const now = "2024-02-29T23:59:59.999Z"
const scopes = ["fs.write", "remote.execute", "terminal.exec", "network", "plugin.execute"]
const grants = ["auto", "batch", "deny"]
const boundaries = ["run", "workspace", "provider", "global"]
const capabilities = ["fs.list_dir", "fs.search", "fs.write_file", "fs.edit_file", "terminal.exec",
  "git.status", "git.diff", "git.log", "model.invoke", "planner.propose", "external_agent.run", "mcp.search", "mcp.call"]
const space = [..."\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"]
const letters = ["0", "A", "_", "-", "é", "e\u0301", "測", "Ș", "😀", "👩‍💻", "\u200b", "\u0085", "\u180e", "\u0000", ...space]
const near = n => [n - 1, n, n + 1]
const sized = n => "😀".repeat(Math.floor(n / 2)) + "a".repeat(n % 2)
const list = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))
const option = (i = 0) => ({ id: "o" + i, label: "Choice " + i })
const question = (i = 0) => ({ id: "q" + i, prompt: "Choose", multiSelect: true, allowOther: true, options: [option(), option(1)] })
const card = (questions = [question()], requestId = "r") => ({ requestId, questions })
const context = (request = card()) => ({ tool: "call", provider: "fixture", now, request })
const approval = (approvalId, scope = "network", grant = "auto") => ({ approvalId, scope, grant })
const answer = (freeText, selectedOptionIds = []) => ({ freeText, selectedOptionIds })
const resume = (entry, q = question()) => ({ ...card([q]), answers: { q0: entry }, prefix: "fixture" })
const stop = (stop, answer) => ({ stop, answer })
const snapshot = (pre, a, b) => ({ pre, stop: a.stop, steps: [a, b] })
const live = (kind, freeText, status = "waiting") => ({
  ...context(), answers: { q0: answer(freeText, ["o1"]) }, run: "run", pending: { requestId: "r", status },
  actions: [{ kind: "deliver", run: "other" }, { kind: "deliver", requestId: "other" },
    { kind }, { kind: "deliver" }, { kind: "withdraw" }],
})
function field(type, value, bounds = {}, name = "item") {
  return {
    fields: [{ name, type, required: true, ...bounds }],
    content: value === undefined ? {} : { [name]: value },
  }
}
function events(...pairs) {
  const started = ["run.started", { permissionSnapshot: [], actor: {}, workspace: {} }]
  return { events: [started, ...pairs].map(([kind, payload, payloadV = 1], index) =>
    ({ runId: "run", seq: index + 1, kind, payloadV, ts: now, payload })) }
}
const ask = (id, text) => ["user_question.requested", {
  ...card([{ ...question(), prompt: text }], id), toolCallId: "call", providerId: "fixture", expiresAt: now,
}]
const settle = (requestId, kind, text) => ["user_question." + kind, {
  requestId, toolCallId: "call", providerId: "fixture", answers: { q0: answer(text) },
}]
const request = data => ["approval.requested", data]
const cancel = ["run.cancel.requested", { reason: "user" }]
const cancelled = ["run.cancelled", {}]

function projectQuestion(patch) {
  const [kind, payload] = ask("r", "a")
  return events([kind, { ...payload, questions: [{ ...question(), ...patch }] }])
}
function projectApproval(preview) {
  return events(request({ ...approval("a", "terminal.exec"), nativeRequest: { commandPreview: preview } }))
}

const offer = (n, toolName, destination = "session") => [{
  type: "addRules", behavior: "allow", destination,
  rules: list(n, i => ({ toolName, ruleContent: "item" + i })),
}]
const formCard = properties => ({
  requestId: "r", serverName: "fixture", mode: "form", message: "Choose",
  requestedSchema: { type: "object", properties },
})
const urlCard = n => {
  const prefix = "https://example.invalid/"
  return { requestId: "r", serverName: "fixture", mode: "url", url: prefix + "x".repeat(n - prefix.length) }
}

function fixedCases(add) {
  for (const n of near(8)) add("offer", offer(n, "Fixture", "projectSettings"))
  for (const n of near(200)) add("offer", offer(1, sized(n - "(item0)".length)))
  for (const n of near(4096)) add("formCard", urlCard(n))
  for (const n of near(20)) add("formCard", formCard(Object.fromEntries(list(n, i => ["field" + i, { type: "boolean" }]))))
  for (const n of near(50)) add("formCard", formCard({ item: { type: "string", enum: list(n, i => "value" + i) } }))
  for (const n of near(200)) add("formCard", formCard({ ["é".repeat(99) + "x".repeat(n - 198)]: { type: "number" } }))
  for (const n of near(500)) add("formCard", formCard({ item: { type: "string", enum: ["A"], enumNames: [sized(n)] } }))
  for (const n of near(1000)) {
    add("reason", { text: "😀".repeat(n) })
    add("reason", { text: "x".repeat(n - 1) + "e\u0301" })
  }
  for (const n of near(2000)) add("projectCard", projectQuestion({ prompt: "😀".repeat(n) }))
  for (const n of near(256)) add("projectCard", projectQuestion({ options: [{ ...option(), label: sized(n) }] }))
  for (const n of near(1000)) add("projectCard", projectQuestion({ options: [{ ...option(), description: "😀".repeat(n) }] }))
  for (const n of near(8192)) add("projectCard", projectApproval("😀".repeat(n)))
  for (const n of [0, 1, 19, 20]) add("projectCard", projectQuestion({ options: list(n, option) }))
  add("projectCard", projectQuestion({ prompt: "", promptCode: "unworded" }))
  for (const scope of scopes) {
    for (const grant of grants) add("approval", approval("a", scope, grant))
    for (const boundary of boundaries) add("boundary", { scope, boundary })
  }
  for (const input of [null, [], {}, ...[null, 1, "", "a\u007f", "a\u0000b", "a\nb", "a😀", ...near(512).map(sized)].map(id => approval(id)),
    approval("a", "future"), approval("a", "network", "future"),
    { ...approval("a"), expectedRequestRevision: 7, expectedRequestEventRef: "native-request:run:7" }]) add("approval", input)
  for (const ch of letters) {
    for (const id of [ch + "a", "a" + ch, "a" + ch + "b"]) add("approval", approval(id))
    add("definition", context(card([{ ...question(), prompt: ch }])))
    add("definition", context(card([{ ...question(), options: [{ ...option(), label: ch }] }])))
    add("answers", resume(answer(ch)))
    add("answerText", resume(answer(ch + "😀" + ch), { ...question(), prompt: ch }))
    for (const n of [5, 6, 7, 19, 20, 21]) add("redaction", { text: ch + "AI" + "za" + "X".repeat(n) + "!" })
  }
  for (const raw of ["", "a b", "a/b", "💡", "a\n", "_", "-", ...near(160).map(n => "a".repeat(n))]) {
    add("definition", context(card([question()], raw)))
    add("definition", context(card([{ ...question(), id: raw }])))
    add("definition", context(card([{ ...question(), options: [{ ...option(), id: raw }] }])))
    add("answerText", { ...resume(answer("x")), requestId: raw })
  }
  for (const n of [0, 1, ...near(4)]) {
    const questions = list(n, question)
    add("definition", context(card(questions)))
    add("answerText", { ...card(questions), answers: Object.fromEntries(questions.map(q => [q.id, answer("x")])), prefix: "fixture" })
  }
  for (const n of [0, 1, ...near(20)]) add("definition", context(card([{ ...question(), options: list(n, option) }])))
  for (const [key, max] of [["prompt", 4000], ["header", 160], ["label", 500], ["description", 2000]]) {
    for (const n of [0, 1, ...near(max)]) {
      const patch = { [key]: sized(n) }
      add("definition", context(card([{ ...question(), ...(["label", "description"].includes(key) ? { options: [{ ...option(), ...patch }] } : patch) }])))
    }
  }
  add("definition", context(card([question(), question()])))
  add("definition", context(card([{ ...question(), options: [option(), option()] }])))
  add("definition", context(card([{ ...question(), prompt: "", promptCode: "unworded" }])))
  for (const instant of [now, "2000-01-01T00:00:00+05:30", "1970-01-01T00:00:00.001Z", "invalid"]) {
    add("definition", { ...context(), now: instant })
    for (const answered of ["r", "other"]) add("followUp", { ...context(), now: instant, answered })
  }
  for (const entry of [{}, answer(""), answer("x"), answer("x", ["o0"]), answer("", ["o1", "o0"]),
    answer("", ["o0", "o0"]), answer("x", ["missing"]), { selectedOptionIds: null }, { selectedOptionIds: ["o1"] }]) {
    for (const multiSelect of [true, false]) for (const allowOther of [true, false]) {
      const x = resume(entry, { ...question(), multiSelect, allowOther })
      add("answers", x)
      add("answerText", x)
    }
  }
  for (const answers of [{}, { missing: answer("x") }, { q0: answer("x"), missing: answer("y") }]) {
    const input = { ...resume(answer("x")), answers }
    add("answers", input)
    add("answerText", input)
  }
  for (const n of near(4000)) {
    add("answerText", resume(answer(sized(n))))
    add("answerText", resume(answer(sized(n - option().label.length - 2), ["o0"])))
  }
  for (const kind of ["deliver", "withdraw", "abort"]) for (const status of ["waiting", "answered"]) add("live", live(kind, "a", status))
  add("live", { ...live("deliver", "x"), aborted: true })
  add("live", { ...live("deliver", "x"), run: null })
  for (const n of [0, 1, 2, 3, 4]) add("form", field("string", "😀".repeat(n), { minLength: 2, maxLength: 3 }))
  for (const n of near(16000)) add("form", field("string", "x".repeat(n)))
  for (const type of ["integer", "number"]) for (const n of [-2, -1, 0, 0.5, 1, 2]) add("form", field(type, n, { minimum: -1, maximum: 1 }))
  for (const value of ["A", "B", undefined]) add("form", field("enum", value, { options: [{ value: "A", label: "A" }] }))
  for (const value of [true, false]) add("form", field("boolean", value))
  for (const format of ["date", "date-time", "uri", "email"]) add("form", field("string", "invalid", { format }))
  for (const capability of [...capabilities, "", "future"]) add("stopPolicy", { capability })
  const bits = [false, true]
  for (const pre of bits) for (const s of bits) for (const a of bits) for (const t of bits) for (const b of bits) {
    add("stopSnapshot", snapshot(pre, stop(s, a), stop(t, b)))
  }
  const first = approval("a"), second = approval("b", "terminal.exec", "batch")
  for (const decision of ["granted", "batched", "rejected"]) for (const native of [true, false]) {
    const body = { ...first, boundary: "run", ...(native ? { nativeRequest: {} } : {}) }
    add("approvalState", events(request(body), request(second), request(body), ["approval." + decision, body]))
    add("cancelState", events(request(body), cancel, ["approval." + decision, body], cancelled))
  }
  add("approvalState", events(request(first), ["approval.future", {}], ["approval.granted", first, 2], request(second)))
  add("approvalState", events(request(first), ["approval.granted", first], request(second), ["approval.batched", second]))
  for (const kind of ["answered", "cancelled", "timed_out", "resume_started"]) {
    for (const id of ["r", "s", "absent"]) add("questionState", events(ask("r", "a"), ask("s", "b"), settle(id, kind, "😀")))
    add("cancelState", events(ask("r", "a"), cancel, settle("r", kind, "b"), cancelled))
  }
  add("questionState", events(ask("r", "a"), settle("r", "answered", "b"), ask("s", "c"), settle("r", "resume_started", "d")))
  for (const last of [cancelled, ["run.finished", {}], ["run.failed", { reason: "fixture" }]]) {
    add("cancelState", events(cancel, request(first), ask("r", "a"), last, cancel))
  }
  for (const text of ["", "plain", "a\r\nb", JSON.stringify({ token: "fixture", text: "😀" }), "token = fixture",
    "Authorization: Bearer fixture", "token: \"fixture\"\nsecond", "literal \\u0000", "token = 'x'"]) add("redaction", { text })
  add("canonical", { "\ue000": 1, "😀": 2, "é": 3, "e\u0301": 4, "a\u200b": 5, "a": 6, "10": null, "2": true })
}

export const families = ["approval", "reason", "projectCard", "offer", "formCard", "boundary", "definition", "followUp", "answers", "answerText", "live", "form",
  "stopPolicy", "stopSnapshot", "approvalState", "questionState", "cancelState", "redaction", "canonical", "sessionCommand", "providerText", ...messageFamilies]

export function corpus() {
  const rows = baseCases()
  function sample(format, name, value, verdict, origin = "fixed") {
    rows.push({
      family: "form", origin, id: ["mcp", "format", format, name].join("/"),
      input: field("string", value, { format }), formatVerdict: verdict,
    })
  }
  // Common verdicts are declared once. Dialect cases exercise byte parity
  // without prescribing a new wire policy for the editor.
  for (const [format, ok, bad, dialect] of [
    ["date", {
      leap: "2024-02-29", centuryLeap: "2000-02-29", monthEnd: "2026-04-30", yearEnd: "2026-12-31",
    }, {
      commonYear: "2023-02-29", century: "1900-02-29", dayOverflow: "2024-02-30", april: "2026-04-31",
      zeroDay: "2026-01-00", zeroMonth: "2026-00-01", monthOverflow: "2026-13-01", embeddedSpace: "2024-02- 9",
    }, {
      short: "2024-2-9", localOrder: "29.02.2024", includesTime: "2024-02-29T12:34:56Z",
    }],
    ["date-time", {
      utc: "2024-02-29T00:00:00Z", fraction: "2000-02-29T23:59:59.999Z",
      east: "2024-03-01T00:10:00+05:30", west: "2024-02-29T23:59:59-03:30",
    }, {
      invalidDay: "2024-04-31T12:00:00Z", commonYear: "2023-02-29T09:10:11+02:00",
      hour: "2024-01-01T25:00:00Z", minute: "2024-01-01T00:60:00Z", second: "2024-01-01T00:00:61Z",
      offsetHour: "2024-01-01T00:00:00+24:00", offsetMinute: "2024-01-01T00:00:00-03:60",
      brokenOffset: "2024-01-01T00:00:00+0x:00", invalidLocal: "2023-02-29T10:15",
    }, {
      local: "2024-02-29T10:15", localSeconds: "2024-02-29T10:15:01", localFraction: "2024-02-29T10:15:01.125",
      dateOnly: "2024-02-29", spaceSeparator: "2024-02-29 10:15:01", compactOffset: "2024-02-29T10:15:01+0530",
      spaceOffset: "2024-02-29T10:15:01 +05:30", endOfDay: "2024-02-29T24:00:00Z",
    }],
    ["email", {
      simple: "a@example.invalid", alias: "a.b+tag@sub.example.invalid",
    }, {
      missingAt: "a.example.invalid", doubleAt: "a@@example.invalid", emptyName: "@example.invalid",
      emptyDomain: "a@", localSpace: "a b@example.invalid", domainSpace: "a@ex ample.invalid",
      noBreakSpace: "a\u00a0b@example.invalid",
    }, {
      singleLabel: "a@local", unicode: "ș@example.invalid", consecutiveDots: "a..b@example.invalid",
    }],
    ["uri", {
      absolute: "https://example.invalid/", encoded: "https://example.invalid/a%20b?q=1#part",
    }, {
      relative: "/relative/path", missingScheme: "example.invalid/path", emptyHost: "https://",
      badScheme: "1abc://example.invalid/", hostSpace: "https://bad host.invalid/",
      portOverflow: "https://example.invalid:65536/",
    }, {
      urn: "urn:example:fixture", mailto: "mailto:a@example.invalid", unicode: "https://example.invalid/ș",
      pathSpace: "https://example.invalid/a b", tab: "https://example.invalid/a\tb",
    }],
  ]) {
    for (const [name, value] of Object.entries(ok)) sample(format, name, value, "accept")
    for (const [name, value] of Object.entries(bad)) sample(format, name, value, "reject")
    for (const [name, value] of Object.entries(dialect)) sample(format, name, value, "compare")
    const first = Object.values(ok)[0]
    sample(format, "leading", " " + first, "compare")
    sample(format, "trailing", first + " ", "compare")
    sample(format, "unicodeEdges", "\ufeff" + first + "\u00a0", "compare")
    sample(format, "lineEdges", "\t" + first + "\r\n", "compare")
  }

  // Independent stream so adding format inputs cannot shift the other cases.
  let state = seed
  for (let i = 0; i < 8; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const year = 2000 + 4 * (state % 25)
    const minute = String(state % 60).padStart(2, "0")
    const sign = i % 2 ? "-" : "+"
    const part = state.toString(36)
    const name = "seed-" + i
    const verdict = i % 2 ? "reject" : "accept"
    sample("date", name, String(year + i % 2) + "-02-29", verdict, "generated")
    sample("date-time", name, year + "-02-29T12:" + minute + ":00" + sign + "03:" + (i % 2 ? "60" : minute), verdict, "generated")
    sample("email", name, "a+" + part + (i % 2 ? "@@" : "@") + "example.invalid", verdict, "generated")
    sample("uri", name, (i % 2 ? "/" : "https://example.invalid/") + part, verdict, "generated")
  }
  rows.push(...messageCases(seed))
  return rows
}

function baseCases() {
  const rows = []
  let state = seed
  function next() {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  const pick = values => values[next() % values.length]
  const flag = () => (next() & 1) === 1
  const word = () => list(1 + next() % 12, () => pick(letters)).join("")
  const add = origin => (family, input) => rows.push({ id: [family, origin, rows.length].join("/"), family, origin, input })
  fixedCases(add("fixed"))
  const gen = add("generated")
  for (let i = 0; i < 64; i++) {
    const text = word(), scope = pick(scopes), grant = pick(grants)
    const data = approval("a" + text + "b", scope, grant)
    gen("approval", data)
    gen("offer", offer(1 + next() % 12, "Fixture" + text + "X", flag() ? "session" : "projectSettings"))
    gen("formCard", flag() ? urlCard(4020 + next() % 140) : formCard({ item: { type: "string", title: "x" + text } }))
    gen("reason", { text: "a" + text.repeat(1 + next() % 256) + "z" })
    gen("projectCard", flag() ? projectQuestion({ prompt: "a" + text }) : projectApproval(text))
    gen("boundary", { scope, boundary: pick(boundaries) })
    const q = { ...question(), prompt: text, allowOther: flag(), multiSelect: flag(), options: list(next() % 23, option) }
    const input = context(card([q]))
    gen("definition", input)
    gen("followUp", { ...input, answered: flag() ? "r" : text })
    const entry = resume(answer(text, list(next() % 4, () => "o" + (next() % 6))), q)
    gen("answers", entry)
    gen("answerText", entry)
    gen("live", live(pick(["abort", "deliver", "withdraw"]), text, flag() ? "waiting" : "answered"))
    gen("form", field("string", "x" + text + "x", { minLength: next() % 4, maxLength: 4 + next() % 16 }))
    gen("stopPolicy", { capability: flag() ? pick(capabilities) : text })
    gen("stopSnapshot", snapshot(flag(), stop(flag(), flag()), stop(flag(), flag())))
    const pending = request(data)
    const decided = ["approval." + pick(["granted", "rejected", "batched"]), { ...data, boundary: pick(boundaries) }]
    const asked = ask("r", text), answered = settle(pick(["r", "s"]), pick(["answered", "cancelled", "timed_out"]), text)
    gen("approvalState", events(pending, request(approval("other", scope, grant)), decided))
    gen("questionState", events(asked, ask("s", word()), answered))
    gen("cancelState", events(pending, cancel, asked, flag() ? decided : answered, cancelled))
    gen("redaction", { text: text + "AI" + "za" + "X".repeat(next() % 32) + word() })
    gen("canonical", { [text]: [word(), flag(), null], [word()]: { [word()]: i } })
  }
  for (const command of ["/compact", "/clear"]) {
    for (const separator of letters) add("fixed")("sessionCommand", { message: command + separator + "more" })
    for (const message of [command, " " + command, command + "ed"]) add("fixed")("sessionCommand", { message })
    for (let i = 0; i < 64; i++) gen("sessionCommand", { message: command + word() })
  }
  for (const scheme of ["Basic", "Bearer"]) {
    const sample = "Authorization: " + scheme + " fixture"
    for (const prefix of ["", ...letters]) add("fixed")("providerText", { text: prefix + sample })
    for (let i = 0; i < 64; i++) gen("providerText", { text: word() + sample })
  }
  return rows
}

// Keep the original sequence and seed stable. The added cases have semantic IDs.
const enumEncodings = ["enumNames", "oneOf", "anyOf"]
const ascii = n => "x".repeat(n)
const utf8Bytes = n => "😀".repeat(Math.floor(n / 4)) + ascii(n % 4)
const decomposed = n => "e\u0301".repeat(Math.floor(n / 2)) + ascii(n % 2)

function enumProbe(encoding, options) {
  const choice = encoding === "enumNames"
    ? { enum: options.map(o => o.value), enumNames: options.map(o => o.label) }
    : { [encoding]: options.map(o => ({ const: o.value, title: o.label })) }
  // Both readers see the same options through their own input formats. In
  // particular, a native conversion to plain text must not erase the TS input.
  return {
    ...formCard({ item: { type: "string", ...choice } }),
    sourceFields: [{ name: "item", type: "enum", required: false, options }],
  }
}

export function mcpWitnesses(limits) {
  const rows = []
  const add = (name, input, family = "formCard", origin = "fixed") => {
    rows.push({ id: "mcp/" + name, origin, family, input })
  }
  function edge(key, unit) {
    const limit = limits[key]
    if (limit?.unit !== unit || !Number.isSafeInteger(limit.value) || limit.value <= 0) {
      throw new Error("Missing or invalid MCP boundary " + key)
    }
    return near(limit.value)
  }
  const title = edge("elicitationTitle", "utf16")
  const optionBytes = edge("elicitationOptionValue", "bytes")
  const optionCount = edge("elicitationOptions", "items")
  const inputScalars = edge("elicitationInput", "unicodeScalars")
  for (const encoding of enumEncodings) {
    for (const [kind, make] of [["ascii", ascii], ["astral", sized], ["combining", decomposed]]) {
      for (const n of title) {
        add(["label", encoding, kind, n].join("/"), enumProbe(encoding, [
          { value: "first", label: "Before" }, { value: "selected", label: make(n) }, { value: "last", label: "After" },
        ]))
      }
    }
    for (const n of optionBytes) {
      add(["value", encoding, n].join("/"), enumProbe(encoding, [
        { value: "before", label: "Before" }, { value: utf8Bytes(n), label: "Choice" },
      ]))
    }
    for (const n of optionCount) {
      add(["options", encoding, n].join("/"), enumProbe(encoding,
        list(n, i => ({ value: "v" + i, label: "Choice " + i }))))
    }
  }
  for (const n of inputScalars) {
    add("input/astral/" + n, field("string", "😀".repeat(n)), "form")
    add("input/combining/" + n, field("string", decomposed(n)), "form")
  }
  for (const n of edge("elicitationFields", "items")) {
    const properties = Object.fromEntries(list(n, i => ["f" + i, { type: "boolean" }]))
    add("fields/" + n, { ...formCard(properties), sourceFields: Object.keys(properties).map(name => ({ name, type: "boolean" })) })
  }
  for (const n of edge("elicitationFieldName", "bytes")) {
    const name = utf8Bytes(n)
    add("name/" + n, { ...formCard({ [name]: { type: "integer" } }), sourceFields: [{ name, type: "integer" }] })
  }
  for (const n of edge("elicitationUrl", "bytes")) add("url/" + n, { ...urlCard(n), sourceUrl: true })
  for (const n of edge("elicitationServer", "utf16")) add("server/" + n, { ...formCard({}), serverName: sized(n), admission: true })
  for (const n of edge("elicitationMessage", "utf16")) add("message/" + n, { ...formCard({}), message: sized(n) })
  for (const [key, sizes] of [["title", title], ["description", edge("elicitationDescription", "utf16")]]) {
    for (const n of sizes) {
      const property = { type: "string", [key]: sized(n) }
      add(key + "/" + n, { ...formCard({ item: property }), sourceFields: [{ name: "item", ...property }] })
    }
  }
  for (const [name, text] of [["empty", ""], ["space", "\u00a0"], ["invisible", "\u200b"]]) {
    add("required/" + name, field("string", text), "form")
  }
  // Same seed on every platform, separate stream from the original fixtures.
  let state = seed
  for (let i = 0; i < 36; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const n = title[Math.floor(i / enumEncodings.length) % title.length]
    const prefix = ["漢", "a", "😀", "e\u0301"][state % 4]
    const label = prefix.repeat(Math.floor(n / prefix.length)) + ascii(n % prefix.length)
    const encoding = enumEncodings[i % enumEncodings.length]
    add(["seed", encoding, n, i].join("/"), enumProbe(encoding,
      [{ value: "choice-" + state, label }]), "formCard", "generated")
  }
  return rows
}
