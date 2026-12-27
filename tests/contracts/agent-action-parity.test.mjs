import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import test from "node:test"
import { readCodevalanchePeerMessageTurn } from "../../lib/agent/codevalanchePeerMessageTurn.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { corpus, families, mcpWitnesses, seed } from "./agent-action-corpus.mjs"
import { messageFamilies } from "./message-parity-corpus.mjs"
import { independentLine, typescriptLine } from "./agent-action-typescript.mjs"

const limits = operationContracts["runs.question"].policy.limits
const allCases = () => [...corpus(), ...mcpWitnesses(limits)]

function checkMessages(rows) {
  for (const family of messageFamilies) {
    const cases = rows.filter(row => row.family === family)
    const fixed = cases.filter(row => row.origin === "fixed")
    assert.ok(fixed.length >= 8 && fixed.every(row => independentLine(row)), "Missing fixed witness for " + family)
    assert.ok(cases.filter(row => row.origin === "generated").length >= 32, "Missing generated inputs for " + family)
    assert.equal(new Set(cases.map(row => JSON.stringify(row.input))).size, cases.length, "Duplicate input for " + family)
  }
  // Keep the exact pair and the cut pair distinct even if names and counts survive.
  return [["exact", 198, "😀"], ["split", 199, "\ufffd"]].map(([label, count, end]) => {
    const id = "peerHeading/fixed/" + label
    const index = rows.findIndex(row => row.id === id)
    const row = rows[index]
    assert.ok(row?.family === "peerHeading" && row.origin === "fixed", "Missing " + id)
    const prefix = "a".repeat(count)
    assert.equal(row.input.fromTitle, prefix + "😀", "Wrong UTF-16 input for " + id)
    const fromTitle = prefix + end
    const fromConversationId = "cwc_a-1"
    assert.equal(row.input.fromConversationId, fromConversationId, id)
    assert.equal(row.messageWitness, 'Codevalanche: a message from the conversation "' + fromTitle +
      '" (codevalanche://conversation/' + fromConversationId + ').', "Wrong heading witness for " + id)
    return { index, id, fromTitle, fromConversationId }
  })
}

// peer_prompt follows the heading with LF. Studio must recover both fields.
function checkHeadingReader(headings, lineAt) {
  for (const { index, id, fromTitle, fromConversationId } of headings) {
    const parsed = readCodevalanchePeerMessageTurn(lineAt(index) + "\n")
    assert.deepEqual(parsed, { fromTitle, fromConversationId }, "Studio heading mismatch for " + id)
  }
}

function checkLabels(rows) {
  const max = limits.elicitationTitle.value
  for (const encoding of ["enumNames", "oneOf", "anyOf"]) {
    for (const kind of ["ascii", "astral", "combining"]) {
      for (const n of [max - 1, max, max + 1]) {
        const id = ["mcp", "label", encoding, kind, n].join("/")
        const row = rows.find(candidate => candidate.id === id)
        assert.ok(row, "Missing " + id)
        const property = row.input.requestedSchema.properties.item
        const label = encoding === "enumNames" ? property.enumNames[1] : property[encoding][1].title
        const { options } = row.input.sourceFields[0]
        assert.equal(label.length, n, id)
        assert.equal(options[1].label, label, id)
        assert.notEqual(options[1].value, label, id)
        if (kind === "astral") assert.ok([...label].length < n, id)
        if (kind === "combining") assert.notEqual(label.normalize("NFC"), label, id)
        assert.ok(independentLine(row), id)
      }
    }
  }
}

function compare(rows, expected, actual, independent = []) {
  assert.equal(rows.length, expected.length)
  assert.ok(rows.length > 0)
  const mismatches = []
  let start = 0
  for (const [i, line] of expected.entries()) {
    const end = actual.indexOf(10, start)
    assert.ok(end >= start, "Missing or unterminated record " + rows[i].id)
    const received = actual.subarray(start, end + 1)
    const source = independent[i]
    const primaryDiffers = !received.equals(line)
    const sourceDiffers = source != null && !received.equals(source)
    if (primaryDiffers || sourceDiffers) {
      const peer = primaryDiffers ? line : source
      let offset = 0
      while (offset < Math.min(peer.length, received.length) && peer[offset] === received[offset]) offset++
      mismatches.push({ id: rows[i].id, offset, tsBytes: peer.length, rustBytes: received.length,
        primaryDiffers, sourceDiffers })
    }
    start = end + 1
  }
  assert.equal(start, actual.length, "Unexpected bytes after the final record")
  for (const [i, row] of rows.entries()) {
    if (typeof row.id !== "string" || !row.id.startsWith("mcp/format/")) continue
    const verdict = row.formatVerdict
    assert.ok(["accept", "reject", "compare"].includes(verdict), "Missing format verdict for " + row.id)
    if (verdict === "compare" || mismatches.some(item => item.id === row.id)) continue
    // Identical bytes can still encode a wrong verdict on both sides.
    const { result } = JSON.parse(expected[i].toString("utf8"))
    const key = row.input.fields[0].name
    const accepted = result.content != null && Object.hasOwn(result.content, key)
    const rejected = result.rejectedField === key
    if (accepted === rejected || accepted !== (verdict === "accept")) {
      mismatches.push({ id: row.id, expectedVerdict: verdict, accepted, rejected })
    }
  }
  return mismatches
}

function count(rows) {
  const ids = new Set()
  const coverage = Object.fromEntries(families.map(name => [name, { fixed: 0, generated: 0 }]))
  for (const row of rows) {
    assert.ok(!ids.has(row.id), "Duplicate " + row.id)
    ids.add(row.id)
    assert.ok(Object.hasOwn(coverage, row.family), row.id)
    assert.ok(Object.hasOwn(coverage[row.family], row.origin), row.id)
    coverage[row.family][row.origin]++
  }
  for (const [family, counts] of Object.entries(coverage)) {
    assert.ok(counts.fixed > 0 && counts.generated > 0, "Incomplete corpus for " + family)
  }
  return coverage
}

test("the comparator rejects changes to bytes, order, record count and framing", () => {
  const inputs = corpus()
  const headings = checkMessages(inputs)
  checkHeadingReader(headings, index => inputs[index].messageWitness)
  for (const { id, index } of headings) {
    const changed = patch => inputs.map((row, i) => i === index ? { ...row, ...patch } : row)
    assert.throws(() => checkMessages(changed({
      input: { ...inputs[index].input, fromTitle: "ascii" },
      messageWitness: 'Codevalanche: a message from the conversation "ascii" (codevalanche://conversation/cwc_a-1).',
    })), /Wrong UTF-16 input/)
    assert.throws(() => checkMessages(changed({ messageWitness: "" })), /Wrong heading witness/)
    const truncated = inputs[index].messageWitness.replace(/." \(/u, '" (')
    assert.throws(() => checkHeadingReader(headings, i => i === index ? truncated : inputs[i].messageWitness),
      error => error.message.includes("Studio heading mismatch for " + id))
  }
  assert.throws(() => checkMessages(inputs.filter(row => row.id !== "peerHeading/fixed/split")), /Missing/)
  assert.throws(() => checkMessages(inputs.map(row => row.id === "peerReference/fixed/161"
    ? { ...row, messageWitness: undefined } : row)), /Missing fixed witness/)
  const examples = inputs.filter(row => row.formatVerdict)
  for (const format of ["date", "date-time", "email", "uri"]) {
    for (const verdict of ["accept", "reject"]) {
      const row = examples.find(item => item.input.fields[0].format === format && item.formatVerdict === verdict)
      assert.ok(row, "Missing " + format + " " + verdict)
      const wrong = verdict === "accept" ? { rejectedField: row.input.fields[0].name } : { content: row.input.content }
      const bytes = Buffer.from(JSON.stringify({ id: row.id, result: wrong }) + "\n")
      assert.equal(compare([row], [bytes], bytes)[0].expectedVerdict, verdict)
    }
  }
  const lines = ["é", "😀"].map(s => Buffer.from(JSON.stringify(s) + "\n"))
  const rows = lines.map((_, id) => ({ id }))
  const bytes = Buffer.concat(lines)
  assert.deepEqual(compare(rows, lines, bytes), [])
  assert.equal(compare(rows, lines, Buffer.concat([...lines].reverse())).length, 2)
  const changed = Buffer.from(bytes)
  changed[1] ^= 1
  assert.equal(compare(rows, lines, changed)[0].offset, 1)
  const sourceOnly = compare(rows, lines, bytes, [lines[1], null])
  assert.equal(sourceOnly.length, 1)
  assert.equal(sourceOnly[0].primaryDiffers, false)
  assert.equal(sourceOnly[0].sourceDiffers, true)
  assert.throws(() => compare(rows, lines, bytes.subarray(0, -1)), /unterminated/)
  assert.throws(() => compare(rows, lines, lines[0]), /Missing/)
  assert.throws(() => compare(rows, lines, Buffer.concat([bytes, lines[0]])), /Unexpected/)
  assert.throws(() => count([]), /Incomplete/)
  const witnesses = mcpWitnesses(limits)
  checkLabels(witnesses)
  const missing = witnesses.filter(row => row.id !== "mcp/label/oneOf/astral/" + (limits.elicitationTitle.value + 1))
  assert.throws(() => checkLabels(missing), /Missing mcp/)
})

test("agent actions produce identical canonical UTF-8 bytes in Rust and TypeScript", async t => {
  const rows = allCases()
  checkLabels(rows)
  const headings = checkMessages(rows)
  const coverage = count(rows)
  const lines = rows.map(row => JSON.stringify(row) + "\n")
  assert.deepEqual(allCases().map(row => JSON.stringify(row) + "\n"), lines, "Unstable seed")
  const input = Buffer.from(lines.join(""), "utf8")
  const sha256 = createHash("sha256").update(input).digest("hex")
  const fixed = rows.filter(row => row.origin === "fixed").length
  const report = {
    ok: false, seed, total: rows.length, fixed, generated: rows.length - fixed,
    compared: 0, independent: 0, mismatches: [], families: coverage, sha256,
  }
  try {
    const rust = spawnSync("cargo", [
      "run", "--quiet", "--offline", "--locked", "--package", "codevalanche-agent-runtime",
      "--example", "agent_action_parity",
    ], {
      cwd: new URL("../../desktop/native/rust/", import.meta.url),
      input, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    })
    if (rust.error) throw rust.error
    assert.equal(rust.signal, null)
    assert.equal(rust.status, 0, rust.stderr.toString("utf8"))
    const nativeLines = rust.stdout.toString("utf8").split("\n")
    assert.equal(nativeLines.pop(), "", "Unterminated Rust output")
    assert.equal(nativeLines.length, rows.length, "Rust output cardinality mismatch")
    const expected = []
    const independent = []
    for (const [index, line] of lines.entries()) {
      // Read the same wire data as the native peer. No object identity crosses rows.
      const row = JSON.parse(line)
      try {
        independent.push(independentLine(row))
        expected.push(await typescriptLine(row, nativeLines[index]))
      } catch (cause) {
        throw new Error("TypeScript failed for " + row.id, { cause })
      }
    }
    report.independent = independent.filter(Boolean).length
    assert.ok(report.independent > 0, "Missing independent MCP witnesses")
    report.mismatches = compare(rows, expected, rust.stdout, independent)
    report.compared = expected.length
    assert.equal(report.mismatches.length, 0, "Action parity mismatch. See case IDs and byte offsets.")
    checkHeadingReader(headings, index => JSON.parse(nativeLines[index]).result)
    report.ok = true
  } finally {
    t.diagnostic("CV_AGENT_ACTION_PARITY " + JSON.stringify(report))
  }
})
