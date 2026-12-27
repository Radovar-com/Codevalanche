import test from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createRouteBuildProbe, readMessageOwners } from "../../scripts/contracts/check-route-build.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const runsDir = resolve(root, "desktop/native/rust/codevalanche-agent-runtime/src/http/runs")
const routeDefFile = resolve(root, "desktop/native/rust/codevalanche-projects/src/route_definition.rs")

function formatReorderedEntries(entries) {
  const reversed = [...entries].reverse()
  const lines = [
    "owners! /* block comment before brace */ {",
    "    // Leading comment with decoy entry that must be ignored:",
    '    /* "decoy.operation" => runs::decoy::operation_contract, */',
    "    typed {",
  ]
  for (let i = 0; i < reversed.length; i += 1) {
    const entry = reversed[i]
    const spacedPath = [...entry.moduleParts, "operation_contract"].join(" :: ")
    if (i % 4 === 0) {
      lines.push(`        // Reordered entry ${i}`)
      lines.push(`        ${JSON.stringify(entry.id)} /* mid */ => ${spacedPath},`)
    } else if (i % 4 === 1 && i + 1 < reversed.length) {
      const next = reversed[i + 1]
      const nextPath = [...next.moduleParts, "operation_contract"].join("::")
      lines.push(`        ${JSON.stringify(entry.id)} => ${spacedPath}, ${JSON.stringify(next.id)} => ${nextPath},`)
      i += 1
    } else {
      const comma = i + 1 < reversed.length ? "," : ""
      lines.push(`        ${JSON.stringify(entry.id)}`)
      lines.push(`            => ${spacedPath}${comma}`)
    }
  }
  lines.push("    }")
  lines.push("}")
  lines.push("")
  return lines.join("\n")
}

function withStagedFiles({ routeDefinitionSource, ownerEntriesSource }, run) {
  const dir = mkdtempSync(join(tmpdir(), "cv-route-probe-"))
  try {
    for (const file of ["action_routes.rs", "action_contract.rs", "message_contract.rs", "message_owners.rs"]) {
      copyFileSync(join(runsDir, file), join(dir, file))
    }
    const ownerEntriesPath = join(dir, "message_owner_entries.rs")
    if (ownerEntriesSource !== undefined) {
      writeFileSync(ownerEntriesPath, ownerEntriesSource, "utf8")
    } else {
      copyFileSync(join(runsDir, "message_owner_entries.rs"), ownerEntriesPath)
    }
    const routeDefinitionPath = join(dir, "route_definition.rs")
    if (routeDefinitionSource !== undefined) {
      writeFileSync(routeDefinitionPath, routeDefinitionSource, "utf8")
    } else {
      copyFileSync(routeDefFile, routeDefinitionPath)
    }
    return run({
      guardPath: join(dir, "action_routes.rs"),
      actionContractPath: join(dir, "action_contract.rs"),
      messageContractPath: join(dir, "message_contract.rs"),
      ownerEntriesPath,
      routeDefinitionPath,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("readMessageOwners extracts all 24 owners independent of comments, whitespace, and entry order", () => {
  const baseline = readMessageOwners()
  assert.equal(baseline.length, 24)
  const reformattedEntries = formatReorderedEntries(baseline)

  withStagedFiles({ ownerEntriesSource: reformattedEntries }, ({ ownerEntriesPath }) => {
    const extracted = readMessageOwners(ownerEntriesPath)
    assert.equal(extracted.length, baseline.length)
    assert.deepEqual(
      extracted.map(entry => [entry.id, entry.modulePath]),
      [...baseline].reverse().map(entry => [entry.id, entry.modulePath]),
    )
  })
})

test("route build probe accepts reformatted RouteDefinition and reordered commented registry while rejecting real contract breaks", () => {
  const baseline = readMessageOwners()
  const reformattedEntries = formatReorderedEntries(baseline)
  const reformattedRouteDef = [
    "/// Route definition with doc comments, extra whitespace, and reordered fields.",
    "#[derive(Debug)]",
    "pub struct RouteDefinition /* inline comment */ {",
    "    // Methods listed before path; named struct literals remain valid.",
    "    pub methods: &'static [(&'static str, &'static str)],",
    "",
    "    pub path: &'static str,",
    "}",
    "",
  ].join("\n")

  withStagedFiles(
    { routeDefinitionSource: reformattedRouteDef, ownerEntriesSource: reformattedEntries },
    paths => {
      const { probe, routes } = createRouteBuildProbe({ ...paths, log: () => {} })

      assert.deepEqual(probe("control", routes), { label: "control", status: 0, diagnostic: null })
      assert.deepEqual(probe("missing-approve", routes, "approve"), {
        label: "missing-approve", status: 1, diagnostic: "E0425",
      })
      assert.deepEqual(probe("untyped-approve", routes, null, "approve"), {
        label: "untyped-approve", status: 1, diagnostic: "E0308",
      })
      assert.deepEqual(probe("missing-policy-errors", routes, null, null, "errors"), {
        label: "missing-policy-errors", status: 1, diagnostic: "E0063",
      })
      assert.deepEqual(
        probe("undeclared", routes.replace(/\];\s*$/u,
          '    RouteDefinition { path: "/api/codevalanche-desktop/agent/runs/[runId]/undeclared", methods: &[("POST", "agent.run")] },\n];')),
        { label: "undeclared", status: 1, diagnostic: "E0080" },
      )
      assert.deepEqual(
        probe("replaced", routes.replace("/[runId]/effort", "/[runId]/undeclared")),
        { label: "replaced", status: 1, diagnostic: "E0080" },
      )
      assert.deepEqual(
        probe("changed-cancel", routes.replace('/[runId]/cancel"', '/[runId]/undeclared"')),
        { label: "changed-cancel", status: 1, diagnostic: "E0080" },
      )
      assert.deepEqual(probe("message-untyped", routes, null, null, null, "untyped"), {
        label: "message-untyped", status: 1, diagnostic: "E0308",
      })
      assert.deepEqual(probe("message-method", routes, null, null, null, "method"), {
        label: "message-method", status: 1, diagnostic: "E0080",
      })
      assert.deepEqual(probe("message-errors", routes, null, null, null, "errors"), {
        label: "message-errors", status: 1, diagnostic: "E0080",
      })
      assert.deepEqual(probe("message-duplicate", routes, null, null, null, "duplicate", "runs.events"), {
        label: "message-duplicate", status: 1, diagnostic: "E0080",
      })
      assert.deepEqual(probe("message-placeholder", routes, null, null, null, "placeholder", "runs.events"), {
        label: "message-placeholder", status: 1, diagnostic: "E0080",
      })
    },
  )
})

test("missing entry, duplicate owner, foreign error, partial diagnostic, or broken RouteDefinition is rejected", () => {
  const baseline = readMessageOwners()

  withStagedFiles({ ownerEntriesSource: formatReorderedEntries(baseline.slice(0, 23)) }, ({ ownerEntriesPath }) => {
    assert.throws(() => readMessageOwners(ownerEntriesPath), /Missing typed message declarations/u)
  })

  withStagedFiles({ ownerEntriesSource: formatReorderedEntries([...baseline.slice(0, 23), baseline[0]]) }, ({ ownerEntriesPath }) => {
    assert.throws(() => readMessageOwners(ownerEntriesPath), /Missing typed message declarations/u)
  })

  withStagedFiles(
    { ownerEntriesSource: formatReorderedEntries(baseline) + "\nunknown_macro!();\n" },
    ({ ownerEntriesPath }) => {
      assert.throws(() => readMessageOwners(ownerEntriesPath), /Failed to read message owners from Rust/u)
    },
  )

  withStagedFiles(
    { ownerEntriesSource: 'compile_error!("CV_MESSAGE_OWNERS_START\\nworkspaces.close\\truns::workspace_close::operation_contract");\n' },
    ({ ownerEntriesPath }) => {
      assert.throws(() => readMessageOwners(ownerEntriesPath), /Failed to read message owners from Rust/u)
    },
  )

  const brokenRouteDef = "pub struct RouteDefinition { pub path: &'static str }\n"
  withStagedFiles({ routeDefinitionSource: brokenRouteDef }, paths => {
    const { probe, routes } = createRouteBuildProbe({ ...paths, log: () => {} })
    assert.throws(() => probe("control", routes), /Unexpected route compiler result control/u)
  })
})

test("a probe that mutates nothing fails immediately", () => {
  const { probe, routes } = createRouteBuildProbe({ log: () => {} })
  assert.throws(() => probe("undeclared", routes), /No-op/u)
  assert.throws(
    () => probe("message-placeholder", routes, null, null, null, "placeholder", "workspaces.close"),
    /No-op/u,
  )
  assert.throws(
    () => probe("message-unknown", routes, null, null, null, "unknownMutation", "workspaces.close"),
    /No-op/u,
  )
  assert.throws(() => probe("missing-unknown", routes, "nonexistent"), /No-op/u)
  assert.throws(() => probe("missing-policy-unknown", routes, null, null, "nonexistent"), /No-op/u)
})

test("runAll preserves all 46 probe labels, statuses, and diagnostics", () => {
  const logged = []
  const results = createRouteBuildProbe({ log: line => logged.push(JSON.parse(line)) }).runAll()
  assert.equal(results.length, 46)
  assert.deepEqual(logged, results)
  assert.deepEqual(results[0], { label: "control", status: 0, diagnostic: null })
  assert.equal(new Set(results.map(row => row.label)).size, 46)
  for (const row of results.slice(1)) {
    assert.equal(row.status, 1, row.label)
    assert.ok(["E0063", "E0080", "E0308", "E0425"].includes(row.diagnostic), row.label + " " + row.diagnostic)
  }
})
