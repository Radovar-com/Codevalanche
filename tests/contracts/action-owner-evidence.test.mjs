import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { inventory, main, snapshot, verifyActionOwnerEvidence } from "../../scripts/contracts/operation-inventory.mjs"
import { key, runs, runtime } from "../../scripts/contracts/operation-inventory-http.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const files = snapshot(root)
const actionDoc = "contracts/agent-actions.json"
const sortedActions = ["runs.approve", "runs.cancel", "runs.question"]

function nativeEvidenceFrom(sources, order = ["runs.approve", "runs.question", "runs.cancel"]) {
  const operations = JSON.parse(sources.get(actionDoc)).operations
  const actionOwners = order.map(id => {
    const owner = id.split(".")[1]
    const op = operations[id]
    return {
      id,
      tag: owner.toUpperCase(),
      owner,
      method: op.method,
      path: op.path,
      native: op.path.replace("{runId}", "[runId]"),
      action: op.action,
    }
  })
  return { source: "CV_AGENT_ACTIONS_WIRE", operations, actionOwners }
}

function withActionDocument(sources, mutate) {
  const next = new Map(sources)
  const parsed = structuredClone(JSON.parse(next.get(actionDoc)))
  mutate(parsed)
  next.set(actionDoc, JSON.stringify(parsed))
  const generatedFile = "lib/generated/contracts/agent-actions/index.ts"
  const replaced = next.get(generatedFile).replace(
    /export const operationContracts = \{[\s\S]*?\} as const/,
    () => "export const operationContracts = " + JSON.stringify(parsed.operations, null, 2) + " as const",
  )
  assert.notEqual(replaced, next.get(generatedFile), "Missing operationContracts block")
  next.set(generatedFile, replaced)
  return next
}

function withEdit(sources, file, before, after) {
  const next = new Map(sources)
  const raw = next.get(file)
  assert.ok(raw?.includes(before), "Missing edit target in " + file)
  next.set(file, raw.replace(before, after))
  return next
}

test("standalone inventory keeps every candidate, separates observed from confirmed, and rejects --require-actions", () => {
  const standalone = inventory(files, root)
  assert.equal(standalone.summary.globalCandidates, 409)
  assert.deepEqual(standalone.summary.observedActions, sortedActions)
  assert.deepEqual(standalone.summary.confirmedActions, [])
  assert.deepEqual(standalone.summary.linkedActions, [])
  assert.equal(standalone.summary.actionEvidence, "observed-only")
  assert.equal(standalone.summary.completeProvenByInventory, 0)

  for (const tail of ["approve", "question", "cancel"]) {
    const row = standalone.operations.find(item => item.id === key("POST", runs + tail))
    assert.ok(row, tail)
    assert.equal(row.coverage, "observed-action-candidate")
    assert.equal(row.actionProjection?.status, "observed-candidate")
    assert.equal(row.actionProjection?.owner, null)
    assert.ok(row.actionProjection?.calls?.length > 0)
  }

  // A checked-in JSON document alone cannot produce a positive --require-actions verdict.
  const required = main(["--require-actions", "--root=" + root])
  assert.equal(required.ok, false)
  assert.equal(required.summary.globalCandidates, 409)
  assert.deepEqual(required.summary.observedActions, sortedActions)
  assert.deepEqual(required.summary.confirmedActions, [])
  assert.deepEqual(required.summary.linkedActions, [])
  assert.equal(required.summary.actionEvidence, "observed-only")

  const cli = spawnSync(
    process.execPath,
    ["scripts/contracts/operation-inventory.mjs", "--require-actions", "--root=" + root],
    { cwd: root, encoding: "utf8", windowsHide: true },
  )
  assert.equal(cli.status, 1)
  const parsed = JSON.parse(cli.stdout)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.summary.globalCandidates, 409)
  assert.deepEqual(parsed.summary.confirmedActions, [])
})

test("Rust formatting, comments, and declaration order do not break native owner confirmation", () => {
  // Reformat run_actions! and fn operation_contract with multiline spacing,
  // comments, and reordered declarations so fragile text checks would fail.
  let reformatted = withEdit(
    files,
    runtime + "http/runs/action_routes.rs",
    "run_actions! {\n    APPROVE => approve,\n    QUESTION => question,\n    CANCEL => cancel,\n}",
    "run_actions!\n  /* reordered with spacing and comments */\n  {\n    CANCEL   =>   cancel,\n    QUESTION => question,\n    APPROVE  =>  approve,\n  }",
  )
  for (const owner of ["approve", "question", "cancel"]) {
    reformatted = withEdit(
      reformatted,
      runtime + "http/runs/" + owner + ".rs",
      "fn operation_contract(",
      "fn\n  /* formatted declaration */\n  operation_contract\n  (",
    )
  }

  const forward = nativeEvidenceFrom(reformatted, ["runs.approve", "runs.question", "runs.cancel"])
  const reordered = nativeEvidenceFrom(reformatted, ["runs.cancel", "runs.approve", "runs.question"])

  const reportA = inventory(reformatted, root, { nativeActions: forward })
  const reportB = inventory(reformatted, root, { nativeActions: reordered })
  assert.deepEqual(reportA, reportB)
  assert.equal(reportA.summary.globalCandidates, 409)
  assert.deepEqual(reportA.summary.observedActions, sortedActions)
  assert.deepEqual(reportA.summary.confirmedActions, sortedActions)
  assert.deepEqual(reportA.summary.linkedActions, sortedActions)
  assert.equal(reportA.summary.actionEvidence, "native-export")

  for (const owner of ["approve", "question", "cancel"]) {
    const row = reportA.operations.find(item => item.id === key("POST", runs + owner))
    assert.ok(row, owner)
    assert.equal(row.coverage, "confirmed-action-candidate")
    assert.equal(row.actionProjection?.status, "confirmed-native-owner")
    assert.deepEqual(row.actionProjection?.owner, {
      id: "runs." + owner,
      tag: owner.toUpperCase(),
      owner,
      native: "/api/codevalanche-desktop/agent/runs/[runId]/" + owner,
      verifiedBy: "CV_AGENT_ACTIONS_WIRE",
    })
  }

  const viaMain = main(["--require-actions", "--native-actions-stdin", "--root=" + root], {
    stdin: JSON.stringify(reordered),
  })
  assert.equal(viaMain.ok, true)
  assert.equal(viaMain.summary.globalCandidates, 409)
  assert.deepEqual(viaMain.summary.confirmedActions, sortedActions)
  assert.deepEqual(viaMain.summary.linkedActions, sortedActions)
})

test("CLI accepts verified native owner evidence on stdin without temporary files", () => {
  const evidence = nativeEvidenceFrom(files, ["runs.question", "runs.cancel", "runs.approve"])
  const cli = spawnSync(
    process.execPath,
    ["scripts/contracts/operation-inventory.mjs", "--require-actions", "--native-actions-stdin", "--root=" + root],
    { cwd: root, input: JSON.stringify(evidence), encoding: "utf8", windowsHide: true },
  )
  assert.equal(cli.status, 0, cli.stderr)
  const parsed = JSON.parse(cli.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.summary.globalCandidates, 409)
  assert.deepEqual(parsed.summary.observedActions, sortedActions)
  assert.deepEqual(parsed.summary.confirmedActions, sortedActions)
  assert.deepEqual(parsed.summary.linkedActions, sortedActions)
  assert.equal(parsed.summary.actionEvidence, "native-export")
})

test("missing, duplicate, replaced, and incomplete native owner declarations are rejected", () => {
  const actions = JSON.parse(files.get(actionDoc)).operations
  const base = nativeEvidenceFrom(files)
  verifyActionOwnerEvidence(base, actions)

  const checkRejected = (mutated, label) => {
    assert.throws(() => verifyActionOwnerEvidence(mutated, actions), label)
    assert.throws(() => inventory(files, root, { nativeActions: mutated }), label)
  }

  // Missing owner.
  checkRejected({ ...base, actionOwners: base.actionOwners.slice(0, 2) }, "missing owner")

  // Duplicate owner (same length and extra length).
  checkRejected(
    { ...base, actionOwners: [base.actionOwners[0], base.actionOwners[0], base.actionOwners[2]] },
    "duplicate owner at length 3",
  )
  checkRejected(
    { ...base, actionOwners: [...base.actionOwners, base.actionOwners[0]] },
    "duplicate owner at length 4",
  )

  // Replaced action ID or swapped tag/owner/method/path/native/action.
  const replaceCancel = patch => ({
    ...base,
    actionOwners: base.actionOwners.map(entry => entry.id === "runs.cancel" ? { ...entry, ...patch } : entry),
  })
  checkRejected(replaceCancel({ id: "runs.delete", tag: "DELETE", owner: "delete" }), "replaced action id")
  checkRejected(replaceCancel({ tag: "APPROVE" }), "replaced action tag")
  checkRejected(replaceCancel({ owner: "approve" }), "replaced owner name")
  checkRejected(replaceCancel({ method: "GET" }), "replaced method")
  checkRejected(replaceCancel({ path: "/api/codevalanche-desktop/agent/runs/{runId}/other" }), "replaced path")
  checkRejected(replaceCancel({ native: "/api/codevalanche-desktop/agent/runs/[runId]/other" }), "replaced native route")
  checkRejected(replaceCancel({ action: "agent.other" }), "replaced action scope")

  // Incomplete owner declaration (missing, blank, or unexpected extra field).
  for (const field of ["id", "tag", "owner", "method", "path", "native", "action"]) {
    const missingField = {
      ...base,
      actionOwners: base.actionOwners.map(entry => {
        if (entry.id !== "runs.question") return entry
        const copy = { ...entry }
        delete copy[field]
        return copy
      }),
    }
    checkRejected(missingField, "missing field " + field)
    checkRejected(replaceCancel({ [field]: "   " }), "blank field " + field)
  }
  checkRejected(replaceCancel({ extra: "unexpected" }), "unexpected owner field")

  // Wrong evidence source or drifted operations payload.
  checkRejected({ ...base, source: "contracts/agent-actions.json" }, "wrong evidence source")
  const driftedOps = structuredClone(base.operations)
  driftedOps["runs.question"].policy.errors.push("invented_error")
  checkRejected({ ...base, operations: driftedOps }, "drifted native operations")

  // Empty, malformed, or invalid stdin fails closed on CLI and main().
  for (const badStdin of ["", "   ", "{bad", JSON.stringify({ ...base, actionOwners: base.actionOwners.slice(0, 2) })]) {
    assert.throws(() => main(["--require-actions", "--native-actions-stdin", "--root=" + root], { stdin: badStdin }))
    const cli = spawnSync(
      process.execPath,
      ["scripts/contracts/operation-inventory.mjs", "--require-actions", "--native-actions-stdin", "--root=" + root],
      { cwd: root, input: badStdin, encoding: "utf8", windowsHide: true },
    )
    assert.equal(cli.status, 1)
    assert.equal(JSON.parse(cli.stdout).ok, false)
  }

  // Cannot combine archived --commit snapshot with live stdin evidence.
  assert.throws(
    () => main(["--commit=" + "0".repeat(40), "--native-actions-stdin", "--root=" + root], { stdin: JSON.stringify(base) }),
    /Cannot pair --commit/u,
  )
})

test("semantic checks on consumers, routes, projections, and policies remain enforced with native evidence", () => {
  const baseEvidence = nativeEvidenceFrom(files)

  // Missing consumer call fails even with valid native owner evidence.
  const brokenClient = withEdit(
    files,
    "lib/agent/codevalancheAgentProtocolClient.ts",
    "return answerQuestion(",
    "return approveRun(",
  )
  assert.throws(() => inventory(brokenClient, root, { nativeActions: baseEvidence }))

  // Unlinked response type fails even with valid native owner evidence.
  const brokenResponses = withEdit(
    files,
    "lib/agent/codevalancheAgentMessage.generated.ts",
    '"runs.approve": AgentActionResponses["runs.approve"]',
    '"runs.approve": unknown',
  )
  assert.throws(() => inventory(brokenResponses, root, { nativeActions: baseEvidence }), /Response not linked/u)

  // Mismatched route/method between agent-actions and message_contract fails.
  const badSources = withActionDocument(files, doc => {
    doc.operations["runs.cancel"].method = "GET"
  })
  assert.throws(() => inventory(badSources, root, { nativeActions: nativeEvidenceFrom(badSources) }), /Unregistered native action owner runs.cancel/u)

  const mismatch = withActionDocument(files, doc => {
    doc.operations["runs.cancel"].response = { type: "null" }
  })
  assert.throws(() => inventory(mismatch, root, { nativeActions: nativeEvidenceFrom(mismatch) }), /Message projection mismatch runs.cancel/u)

  // Missing policy errors fails even if both documents and native evidence agree.
  const incompleteSources = withActionDocument(files, doc => {
    doc.operations["runs.approve"].policy.errors = []
  })
  assert.throws(
    () => inventory(incompleteSources, root, { nativeActions: nativeEvidenceFrom(incompleteSources) }),
    /Missing errors/u,
  )
})
