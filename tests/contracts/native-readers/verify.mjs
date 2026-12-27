import assert from "node:assert/strict"

// The producer rejects changed writes even where a historical reader tolerates
// incomplete data. Never claim that every tolerated field reached the screen.
export async function verifySamples(plan, rows, consume) {
  const { id, count, ok, invalid, mutations, maximumAccepted } = plan
  const originals = rows.filter(row => row.fault === "original")
  assert.equal(rows.length, count + mutations, id)
  assert.deepEqual(originals.map(row => row.index), Array.from({ length: count }, (_, i) => i), id)
  const members = new Map()
  const statuses = new Set()
  const summary = { originals: count, mutations, accepted: 0, refusal: 0, invalid: 0 }
  for (const row of rows) {
    const { index, fault, key, member, status, bodyText } = row
    assert.equal(row.id, id)
    assert.ok(Number.isInteger(index) && index >= 0 && index < count, id)
    assert.ok(Number.isSafeInteger(member) && member >= 0, id)
    const label = [id, index, fault, key, member].join("/")
    const original = originals[index]
    const verdict = await consume(id, { ...row, body: JSON.parse(bodyText) })
    if (fault === "original") {
      const expected = ok.includes(index) ? "ok" : invalid.includes(index) ? "invalid" : "refusal"
      assert.equal(verdict, expected, label)
      continue
    }
    assert.ok(["invalid", "refusal", "ok"].includes(verdict), label)
    if (fault === "status") {
      assert.ok(!statuses.has(index), label)
      statuses.add(index)
      assert.notEqual(status, original.status, label)
      assert.equal(bodyText, original.bodyText, label)
      assert.notEqual(verdict, "ok", label)
    } else {
      assert.equal(status, original.status, label)
      assert.notDeepEqual(JSON.parse(bodyText), JSON.parse(original.bodyText), label)
      assert.ok(typeof key === "string" && key.length, label)
      const target = JSON.stringify([index, key, member])
      if (!members.has(target)) members.set(target, [])
      members.get(target).push(fault)
    }
    if (verdict === "ok") {
      assert.ok(ok.includes(index), label)
      summary.accepted++
    } else summary[verdict]++
  }
  assert.equal(statuses.size, id === "runs.events" ? 0 : count, id)
  for (const modes of members.values()) assert.deepEqual(modes.sort(), ["omit", "rename", "type"], id)
  assert.ok(summary.accepted <= maximumAccepted, id + " accepted more modified replies")
  return summary
}
